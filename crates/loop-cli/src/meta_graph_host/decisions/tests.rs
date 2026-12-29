use super::*;
use std::sync::Barrier;

fn base() -> Value {
    json!({"authority":"editor","policy":bytes_digest(b"test-policy"),"byte_limit":100,
        "objects":{"label":{"source":"original","contract":bytes_digest(b"text"),"requires":{}}}})
}
fn store() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("decisions.db");
    run(&path, Action::Init, &serde_json::to_vec(&base()).unwrap()).unwrap();
    (dir, path)
}
fn show(path: &Path) -> Value {
    run(path, Action::Show { generation: None }, &[]).unwrap()
}
fn proposal(snapshot: &Value, object: &str, text: &str) -> Value {
    let request = json!({"format":selection::FORMAT,"snapshot":snapshot,"operation":{"op":"propose","object":object,"source":text}});
    let mut out: Value = serde_json::from_slice(
        &selection::evaluate(&serde_json::to_vec(&request).unwrap()).unwrap(),
    )
    .unwrap();
    out["proposal"].take()
}
fn review(path: &Path, text: &str, evidence: &[u8]) -> String {
    let op = json!({"op":"preview","proposals":[proposal(&base(),"label",text)]});
    let result = run(
        path,
        Action::Review {
            evidence: bytes_digest(evidence),
        },
        &serde_json::to_vec(&op).unwrap(),
    )
    .unwrap();
    assert_eq!(
        result["preview"]["candidate"]["objects"]["label"]["source"],
        text
    );
    result["review"].as_str().unwrap().to_owned()
}
fn submit(path: &Path, id: &str, key: &str) -> Result<Value> {
    run(
        path,
        Action::Accept {
            review: id.into(),
            request: key.into(),
        },
        &[],
    )
}

#[test]
fn choice_is_source_free_and_reproduced_before_a_private_review() {
    let (dir, path) = store();
    let a = proposal(&base(), "label", "private candidate");
    let b = proposal(&base(), "label", "competing replacement");
    let input = json!({"op":"preview","proposals":[a,b]}).to_string();
    let before = std::fs::read(&path).unwrap();
    let report = run(&path, Action::Choices, input.as_bytes()).unwrap();
    assert_eq!(std::fs::read(&path).unwrap(), before);
    assert!(!report.to_string().contains("private candidate"));
    assert!(!report.to_string().contains("competing replacement"));
    assert_eq!(report["options"][2]["finding"]["reason"], "collision");
    let first = &report["options"][0];
    let selected = json!({"format":"loop-choice-v1","set":report["set"],"mask":1,"generation":first["generation"],"selection":first["selection"]});
    let file = dir.path().join("choice.json");
    let check = |choice: &Value, db: &Path| {
        std::fs::write(&file, choice.to_string()).unwrap();
        run(
            db,
            Action::ReviewChoice {
                choice: file.clone(),
                evidence: bytes_digest(b"checks"),
            },
            input.as_bytes(),
        )
    };
    for mask in [0, 2, 3, 4] {
        let mut bad = selected.clone();
        bad["mask"] = json!(mask);
        assert!(check(&bad, &path).is_err());
    }
    let (_other, other) = store();
    assert!(check(&selected, &other).is_err());
    assert_eq!(std::fs::read(&path).unwrap(), before);
    let saved = check(&selected, &path).unwrap();
    assert_eq!(saved["preview"]["selection"], first["selection"]);
    assert_eq!(
        saved["preview"]["candidate"]["objects"]["label"]["source"],
        "private candidate"
    );
    assert_eq!(show(&path)["generation"], report["base"]);
    run(&path, Action::Revoke { epoch: 1 }, &[]).unwrap();
    assert!(check(&selected, &path).is_err());
}

#[test]
fn choices_do_not_estimate_joint_cost_from_passing_pairs() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("budget.db");
    let mut s = base();
    for name in ["controls", "render"] {
        s["objects"][name] = s["objects"]["label"].clone();
    }
    run(&path, Action::Init, s.to_string().as_bytes()).unwrap();
    let proposals: Vec<_> = ["controls", "render", "label"]
        .map(|key| proposal(&s, key, &"x".repeat(34)))
        .into();
    let input = json!({"op":"preview","proposals":proposals}).to_string();
    let out = run(&path, Action::Choices, input.as_bytes()).unwrap();
    let options = out["options"].as_array().unwrap();
    assert_eq!(options.len(), 7);
    assert!(options[..6].iter().all(|o| o["selection"].is_string()));
    assert_eq!(
        options[6]["finding"],
        json!({"reason":"budget","bytes":102,"limit":100})
    );
}

fn compare(path: &Path, from: &str, to: &str) -> Result<Value> {
    run(
        path,
        Action::Compare {
            from: from.into(),
            to: to.into(),
        },
        &[],
    )
}

#[test]
fn compare_reads_immutable_pins_without_mutating_the_store() {
    let (_dir, path) = store();
    let initial = show(&path);
    let old = initial["generation"].as_str().unwrap();
    let id = review(&path, "private replacement", b"checks");
    let accepted = submit(&path, &id, "decision").unwrap();
    let new = accepted["generation"].as_str().unwrap();
    let before = std::fs::read(&path).unwrap();

    // The target is historical, not the current head.
    let result = compare(&path, new, old).unwrap();
    assert_eq!(result["status"], "comparison");
    assert_eq!(result["from"], new);
    assert_eq!(result["to"], old);
    assert!(result["changes"].get("label").is_some());
    assert_eq!(result["affected"], json!(["label"]));
    let output = result.to_string();
    assert!(!output.contains(r#""original""#));
    assert!(!output.contains("private replacement"));
    assert_eq!(compare(&path, old, old).unwrap()["changes"], json!({}));
    assert_eq!(std::fs::read(&path).unwrap(), before);
}

#[test]
fn compare_refuses_either_unknown_pin_without_mutation() {
    let (_dir, path) = store();
    let initial = show(&path);
    let known = initial["generation"].as_str().unwrap();
    let unknown = bytes_digest(b"unknown");
    let before = std::fs::read(&path).unwrap();
    for (from, to) in [(known, unknown.as_str()), (unknown.as_str(), known)] {
        let err = compare(&path, from, to).unwrap_err();
        assert_eq!(err.to_string(), "unknown generation");
    }
    assert_eq!(std::fs::read(&path).unwrap(), before);
}

#[test]
fn historical_review_reproduces_after_accept_and_revoke_but_not_after_tamper() {
    let (_dir, path) = store();
    let id = review(&path, "candidate", b"checks");
    let read = || run(&path, Action::ShowReview { review: id.clone() }, &[]);
    let initial = read().unwrap();
    assert_eq!(initial["base"], initial["head"]);
    assert_eq!(initial["operation"]["proposals"][0]["source"], "candidate");
    let accepted = submit(&path, &id, "decision").unwrap();
    run(&path, Action::Revoke { epoch: 1 }, &[]).unwrap();
    let later = read().unwrap();
    assert_eq!(later["current_epoch"], 2);
    assert_eq!(later["epoch"], 1);
    assert_eq!(later["head"], accepted["generation"]);
    assert_eq!(later["preview"], initial["preview"]);
    open(&path, true)
        .unwrap()
        .execute("UPDATE reviews SET evidence=?1", [bytes_digest(b"changed")])
        .unwrap();
    assert!(read().is_err());
}

#[test]
fn reopen_duplicate_key_conflict_and_prior_generation() {
    let (_dir, path) = store();
    let initial = show(&path);
    let a = review(&path, "first", b"verified");
    assert_eq!(a, review(&path, "first", b"verified"));
    let changed = review(&path, "first", b"different");
    assert_ne!(a, changed);
    let accepted = submit(&path, &a, "request-1").unwrap();
    assert_eq!(accepted["status"], "accepted");
    assert_eq!(accepted, submit(&path, &a, "request-1").unwrap());
    assert!(submit(&path, &changed, "request-1").is_err());
    let stale = submit(&path, &changed, "request-2").unwrap();
    assert_eq!(stale["status"], "stale");
    assert_eq!(show(&path)["head"], accepted["generation"]);
    let old = run(
        &path,
        Action::Show {
            generation: Some(initial["head"].as_str().unwrap().into()),
        },
        &[],
    )
    .unwrap();
    assert_eq!(old["snapshot"], base());
    assert_eq!(old["head"], accepted["generation"]);
    assert_eq!(
        run(
            &path,
            Action::Receipt {
                request: "request-1".into()
            },
            &[]
        )
        .unwrap(),
        accepted
    );
}

fn pick(path: &Path, origin: &[u8]) -> Value {
    let mut original = base();
    original["authority"] = json!("publisher");
    let mut upstream = original.clone();
    upstream["objects"]["label"]["source"] = json!("published");
    json!({
        "op":"pick", "original":original, "upstream":upstream, "object":"label",
        "destination":show(path)["generation"], "origin":bytes_digest(origin)
    })
}

fn review_pick(path: &Path, op: &Value) -> Result<Value> {
    run(
        path,
        Action::Review {
            evidence: bytes_digest(b"checks"),
        },
        &serde_json::to_vec(op)?,
    )
}

#[test]
fn sync_requires_a_matching_receipt_reproducible_review_and_current_head() {
    let (dir, path) = store();
    let review = review_pick(&path, &pick(&path, b"sync")).unwrap();
    let id = review["review"].as_str().unwrap();
    let mut plan = json!({"format":"loop-sync-status-v1", "git":{"branch":"main","before":"1".repeat(40),"after":"2".repeat(40)},
        "stores":{"editor":{"request":"apply","review":id,"generation":review["preview"]["generation"]}}});
    let inspect = |pins: &Value| {
        sync::reconcile(
            sync::Options {
                git_dir: dir.path().join("absent"),
                store: vec![format!("editor={}", path.display())],
            },
            &serde_json::to_vec(pins).unwrap(),
        )
    };
    let status = |pins: &Value| {
        let result = inspect(pins).unwrap();
        assert_eq!(result["git"]["status"], "unknown");
        assert_eq!(result["confirmed"], false);
        result["stores"]["editor"]["status"].clone()
    };
    assert_eq!(status(&plan), "pending");
    submit(&path, id, "apply").unwrap();
    let before = std::fs::read(&path).unwrap();
    assert_eq!(status(&plan), "accepted");
    assert_eq!(before, std::fs::read(&path).unwrap());
    plan["stores"]["editor"]["request"] = json!("other");
    assert_eq!(status(&plan), "rejected");
    plan["stores"]["editor"]["request"] = json!("apply");
    run(&path, Action::Revoke { epoch: 1 }, &[]).unwrap();
    assert_eq!(status(&plan), "accepted");
    open(&path, true)
        .unwrap()
        .execute(
            "UPDATE reviews SET evidence=?1",
            [bytes_digest(b"modified")],
        )
        .unwrap();
    assert_eq!(status(&plan), "unknown");
    plan["git"]["branch"] = json!("../HEAD");
    assert!(inspect(&plan).is_err());
    assert!(!dir.path().join("absent").exists());
}

#[test]
fn pick_origin_distinguishes_pending_reviews_not_candidate_generations() {
    let (_dir, path) = store();
    let first = review_pick(&path, &pick(&path, b"first")).unwrap();
    let second = review_pick(&path, &pick(&path, b"second")).unwrap();
    assert_ne!(
        first["preview"]["selection"],
        second["preview"]["selection"]
    );
    assert_ne!(first["review"], second["review"]);
    assert_eq!(
        first["preview"]["generation"],
        second["preview"]["generation"]
    );

    let accepted = submit(&path, first["review"].as_str().unwrap(), "first").unwrap();
    assert_eq!(accepted["status"], "accepted");
    let stale = submit(&path, second["review"].as_str().unwrap(), "second").unwrap();
    assert_eq!(stale["status"], "stale");
    assert_eq!(stale["observed"], accepted["generation"]);
}

#[test]
fn accepted_pick_replays_after_reopen_but_cannot_be_picked_again() {
    let (_dir, path) = store();
    let mut op = pick(&path, b"origin");
    let reviewed = review_pick(&path, &op).unwrap();
    let preview = &reviewed["preview"];
    assert_eq!(preview["status"], "preview");
    assert_eq!(preview["pick"]["object"], "label");
    assert_eq!(preview["pick"]["origin"], op["origin"]);
    let id = reviewed["review"].as_str().unwrap();
    let accepted = submit(&path, id, "decision").unwrap();
    assert_eq!(accepted["status"], "accepted");
    assert_eq!(accepted["pick"], preview["pick"]);
    assert_eq!(accepted["generation"], preview["generation"]);
    assert_eq!(submit(&path, id, "decision").unwrap(), accepted);

    let saved = run(&path, Action::ShowReview { review: id.into() }, &[]).unwrap();
    assert_eq!(saved["operation"], op);
    assert_eq!(&saved["preview"], preview);
    assert_eq!(saved["base"], op["destination"]);
    let current = show(&path);
    assert_eq!(
        current["snapshot"]["objects"]["label"]["source"],
        "published"
    );
    assert_eq!(current["generation"], accepted["generation"]);
    op["destination"] = current["generation"].clone();
    assert!(review_pick(&path, &op).is_err());
}

#[test]
fn receipt_failure_rolls_back_the_generation_and_head_together() {
    let (_dir, path) = store();
    let original = show(&path);
    let id = review(&path, "edit", b"checked");
    let db = open(&path, true).unwrap();
    db.execute_batch("CREATE TRIGGER fail BEFORE INSERT ON decisions BEGIN SELECT RAISE(ABORT, 'test interruption'); END;").unwrap();
    let err = submit(&path, &id, "retry").unwrap_err();
    assert!(err.to_string().contains("test interruption"));
    assert_eq!(original, show(&path));
    assert_eq!(
        db.query_row("SELECT count(*) FROM generations", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
    assert!(receipt(&db, "retry").unwrap().is_none());
    db.execute_batch("DROP TRIGGER fail").unwrap();
    assert_eq!(submit(&path, &id, "retry").unwrap()["status"], "accepted");
}

#[test]
fn epoch_fences_only_pending_work_and_isolates_identical_stores() {
    let (_dir, path) = store();
    let (_other, second) = store();
    let id = review(&path, "edit", b"checked");
    assert_ne!(id, review(&second, "edit", b"checked"));
    assert!(submit(&second, &id, "unrelated").is_err());
    run(&path, Action::Revoke { epoch: 1 }, &[]).unwrap();
    assert!(run(&path, Action::Revoke { epoch: 1 }, &[]).is_err());
    let denied = submit(&path, &id, "old").unwrap();
    assert_eq!(denied["status"], "revoked");
    assert_eq!(show(&path)["snapshot"], base());
    let fresh = review(&path, "edit", b"checked");
    assert_ne!(fresh, id);
    assert_eq!(submit(&path, &fresh, "new").unwrap()["status"], "accepted");
    assert_eq!(submit(&path, &id, "old").unwrap(), denied);
}

#[test]
fn two_connections_do_not_both_win() {
    let (_dir, path) = store();
    let a = review(&path, "a", b"a");
    let b = review(&path, "b", b"b");
    let gate = Barrier::new(2);
    let submit_one = |id: &str, key: &str| {
        gate.wait();
        submit(&path, id, key).unwrap()
    };
    let (x, y) = std::thread::scope(|s| {
        let first = s.spawn(|| submit_one(&a, "a"));
        let second = submit_one(&b, "b");
        (first.join().unwrap(), second)
    });
    let (winner, loser) = if x["status"] == "accepted" {
        (x, y)
    } else {
        (y, x)
    };
    assert_eq!(winner["status"], "accepted");
    assert_eq!(loser["status"], "stale");
    assert_eq!(loser["observed"], winner["generation"]);
    assert_eq!(show(&path)["head"], winner["generation"]);
}

#[test]
fn missing_foreign_and_corrupt_inputs_fail_closed() {
    let (dir, path) = store();
    let other = dir.path().join("unrelated.db");
    let read = || run(&other, Action::Show { generation: None }, &[]);
    assert!(read().is_err());
    assert!(!other.exists());
    assert!(run(&other, Action::Init, br#"{"x":1,"x":2}"#).is_err());
    assert!(!other.exists());
    Connection::open(&other)
        .unwrap()
        .execute_batch("CREATE TABLE unrelated(x)")
        .unwrap();
    assert!(read().is_err());
    assert!(run(&other, Action::Init, &serde_json::to_vec(&base()).unwrap()).is_err());
    let id = review(&path, "changed", b"checked");
    let db = open(&path, true).unwrap();
    db.execute("UPDATE reviews SET evidence=?1", [bytes_digest(b"wrong")])
        .unwrap();
    assert!(submit(&path, &id, "fail").is_err());
    assert!(receipt(&db, "fail").unwrap().is_none());
    let mut forged = base();
    forged["objects"]["label"]["source"] = json!("other");
    db.execute(
        "UPDATE generations SET snapshot=?1",
        [serde_json::to_vec(&forged).unwrap()],
    )
    .unwrap();
    assert!(run(&path, Action::Show { generation: None }, &[]).is_err());
}

#[test]
fn concurrent_provider_edits_survive_both_orders() -> Result<()> {
    for order in [["left", "right"], ["right", "left"]] {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("store.db");
        let mut initial = base();
        for key in order {
            initial["objects"][key] =
                json!({"source":"(module)","contract":bytes_digest(b"wat"),"requires":{}});
        }
        run(&path, Action::Init, initial.to_string().as_bytes())?;
        for key in order {
            let dest = dir.path().join(key);
            run(
                &path,
                Action::Materialize {
                    object: key.into(),
                    dest: dest.clone(),
                },
                &[],
            )?;
            std::fs::write(
                dest.join(format!("provider-{key}.wat")),
                format!("(module (func ${key}))"),
            )?;
        }
        for key in order {
            let checked = run(
                &path,
                Action::ReviewView {
                    view: dir.path().join(key),
                    evidence: bytes_digest(key.as_bytes()),
                },
                &[],
            )?;
            let id = checked["review"].as_str().unwrap();
            let result = submit(&path, id, key)?;
            assert_eq!(result["status"], "accepted");
            assert_eq!(submit(&path, id, key)?, result);
        }
        let current = show(&path);
        for key in order {
            assert_eq!(
                current["snapshot"]["objects"][key]["source"],
                format!("(module (func ${key}))")
            );
        }
    }
    Ok(())
}

fn pin_edit(path: &Path, snapshot: &Value, object: &str, source: &str) -> Result<String> {
    let op = json!({"op":"preview","proposals":[proposal(snapshot,object,source)]});
    Ok(run(
        path,
        Action::Review {
            evidence: bytes_digest(source.as_bytes()),
        },
        op.to_string().as_bytes(),
    )?["review"]
        .as_str()
        .unwrap()
        .into())
}

fn refresh(path: &Path, id: &str) -> Result<Value> {
    run(
        path,
        Action::RecheckReview {
            review: id.into(),
            evidence: bytes_digest(b"fresh checks"),
        },
        &[],
    )
}

#[test]
fn rechecked_pair_races_at_commit_and_cannot_overspend() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("store.db");
    let mut s = base();
    s["byte_limit"] = json!(10);
    s["objects"] = json!({});
    for key in ["grid", "labels", "shadows"] {
        s["objects"][key] = json!({"source":"","contract":bytes_digest(b"text"),"requires":{}});
    }
    run(&path, Action::Init, s.to_string().as_bytes())?;
    let grid = pin_edit(&path, &s, "grid", "1234")?;
    let labels = pin_edit(&path, &s, "labels", "1234")?;
    let shadows = pin_edit(&path, &s, "shadows", "1234")?;
    assert_eq!(submit(&path, &grid, "grid")?["status"], "accepted");
    let left = refresh(&path, &labels)?;
    let right = refresh(&path, &shadows)?;
    assert_eq!(left["preview"]["bytes"], 8);
    assert_eq!(right["preview"]["bytes"], 8);
    let gate = Barrier::new(2);
    let race = |candidate: &Value, key: &str| {
        gate.wait();
        submit(&path, candidate["review"].as_str().unwrap(), key).unwrap()
    };
    let (a, b) = std::thread::scope(|scope| {
        let worker = scope.spawn(|| race(&left, "left"));
        let b = race(&right, "right");
        (worker.join().unwrap(), b)
    });
    let (winner, loser) = if a["status"] == "accepted" {
        (a, b)
    } else {
        (b, a)
    };
    assert_eq!(winner["status"], "accepted");
    assert_eq!(loser["status"], "stale");
    assert_eq!(loser["observed"], winner["generation"]);
    let refused = refresh(&path, loser["review"].as_str().unwrap())?;
    assert_eq!(refused["status"], "quarantined");
    assert_eq!(
        refused["reason"],
        json!({"reason":"budget","bytes":12,"limit":10})
    );
    assert_eq!(show(&path)["head"], winner["generation"]);
    let db = open(&path, false)?;
    assert_eq!(
        db.query_row("SELECT count(*) FROM generations", [], |r| r
            .get::<_, i64>(0))?,
        3
    );
    Ok(())
}

#[test]
fn refused_parent_keeps_child_private_until_explicit_successor() -> Result<()> {
    let (dir, path) = store();
    let loser = review(&path, "draft", b"draft");
    let winner = review(&path, "accepted", b"accepted");
    let recorded = |id: &str| run(&path, Action::ShowReview { review: id.into() }, &[]);
    let draft = recorded(&loser)?;
    let child = dir.path().join("child.json");
    let preview = |parent: &Value| {
        json!({"op":"preview","proposals":[proposal(&parent["preview"]["candidate"],"label","child")]}).to_string()
    };
    let pending = preview(&draft);
    std::fs::write(&child, &pending)?;
    let after = |parent: &str, request: &str| {
        run(
            &path,
            Action::ReviewAfter {
                parent: parent.into(),
                request: request.into(),
                file: child.clone(),
                evidence: bytes_digest(b"child"),
            },
            &[],
        )
    };
    assert_eq!(submit(&path, &winner, "winner")?["status"], "accepted");
    assert_eq!(submit(&path, &loser, "loser")?["status"], "stale");
    assert_eq!(refresh(&path, &loser)?["status"], "quarantined");
    assert_eq!(after(&loser, "loser")?["status"], "quarantined");
    assert_eq!(std::fs::read_to_string(&child)?, pending);
    assert!(after(&winner, "winner").is_err());
    assert_eq!(recorded(&loser)?["operation"], draft["operation"]);
    let current = show(&path);
    // Explicitly restate both alternatives on the winning base. Neither
    // historical proposal nor its approval can be transplanted there.
    let now = &current["snapshot"];
    let resolve = json!({"op":"resolve","source":"accepted + draft","conflicts":[
        proposal(now,"label","accepted"),proposal(now,"label","draft")]});
    let result =
        selection::evaluate_stored(now.to_string().as_bytes(), resolve.to_string().as_bytes())?;
    let op = json!({"op":"preview","proposals":[decode_strict_json(&result)?["proposal"]]});
    let reviewed = run(
        &path,
        Action::Review {
            evidence: bytes_digest(b"resolution"),
        },
        op.to_string().as_bytes(),
    )?;
    let resolved = reviewed["review"].as_str().unwrap().to_owned();
    assert_eq!(
        submit(&path, &resolved, "resolution")?["status"],
        "accepted"
    );
    std::fs::write(&child, preview(&recorded(&resolved)?))?;
    let successor = after(&resolved, "resolution")?;
    assert_eq!(successor["status"], "review");
    run(&path, Action::Revoke { epoch: 1 }, &[])?;
    assert_eq!(after(&resolved, "resolution")?["status"], "quarantined");
    let id = successor["review"].as_str().unwrap();
    assert!(refresh(&path, id).is_err());
    assert_eq!(submit(&path, id, "child")?["status"], "revoked");
    assert_eq!(
        show(&path)["snapshot"]["objects"]["label"]["source"],
        "accepted + draft"
    );
    Ok(())
}

#[test]
fn recheck_refuses_changed_grant_schema_and_transitive_provider_reads() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("store.db");
    let mut s = base();
    let pin = bytes_digest(b"wat");
    for (key, requires) in [
        ("api", json!({})),
        ("panel", json!({"api":pin})),
        ("site", json!({"panel":pin})),
    ] {
        s["objects"][key] = json!({"source":"(module)","contract":pin,"requires":requires});
    }
    run(&path, Action::Init, s.to_string().as_bytes())?;
    for field in ["policy", "schema"] {
        let mut old = s.clone();
        if field == "policy" {
            old["policy"] = json!(bytes_digest(b"other grants"));
        } else {
            old["objects"]["label"]["contract"] = json!(bytes_digest(b"other schema"));
        }
        let op = json!({"op":"recheck","original":old,"proposals":[proposal(&old,"site","(module (func))")]});
        let err = run(
            &path,
            Action::Review {
                evidence: bytes_digest(b"checks"),
            },
            op.to_string().as_bytes(),
        )
        .unwrap_err();
        assert!(matches!(
            err.downcast_ref::<selection::Refusal>(),
            Some(selection::Refusal::Changed { .. })
        ));
    }
    let view = dir.path().join("site");
    run(
        &path,
        Action::Materialize {
            object: "site".into(),
            dest: view.clone(),
        },
        &[],
    )?;
    std::fs::write(view.join("provider-site.wat"), "(module (func))")?;
    let review_site = || {
        run(
            &path,
            Action::ReviewView {
                view: view.clone(),
                evidence: bytes_digest(b"site"),
            },
            &[],
        )
    };
    let api = pin_edit(&path, &s, "api", "(module (memory 1))")?;
    let accepted = submit(&path, &api, "api")?;
    let blocked = review_site()?;
    assert_eq!(blocked["status"], "quarantined");
    assert_eq!(blocked["reason"]["object"], "api");
    let original = run(
        &path,
        Action::ShowReview {
            review: blocked["original_review"].as_str().unwrap().into(),
        },
        &[],
    )?;
    assert_eq!(
        original["preview"]["candidate"]["objects"]["site"]["source"],
        "(module (func))"
    );
    assert_eq!(show(&path)["head"], accepted["generation"]);
    std::fs::remove_file(view.join("provider-panel.wat"))?;
    assert!(review_site().is_err());
    std::fs::write(view.join("provider-panel.wat"), "(module)")?;
    run(&path, Action::Revoke { epoch: 1 }, &[])?;
    assert!(review_site().is_err());
    Ok(())
}

#[test]
fn explicit_prerequisite_survives_a_disjoint_child_and_restart() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("store.db");
    let mut s = base();
    s["objects"]["other"] = s["objects"]["label"].clone();
    run(&path, Action::Init, s.to_string().as_bytes())?;
    let parent = pin_edit(&path, &s, "label", "parent")?;
    submit(&path, &parent, "first")?;
    let now = &show(&path)["snapshot"];
    let file = dir.path().join("child.json");
    let op = json!({"op":"preview","proposals":[proposal(now,"other","child")]});
    std::fs::write(&file, op.to_string())?;
    let generic = pin_edit(&path, now, "other", "child")?;
    let bound = run(
        &path,
        Action::ReviewAfter {
            parent: parent.clone(),
            request: "first".into(),
            file,
            evidence: bytes_digest(b"child"),
        },
        &[],
    )?;
    let id = bound["review"].as_str().unwrap();
    assert_ne!(id, generic);
    let saved = run(&path, Action::ShowReview { review: id.into() }, &[])?;
    assert_eq!(saved["operation"]["parent"], parent);
    assert!(
        run(
            &path,
            Action::Review {
                evidence: bytes_digest(b"child")
            },
            saved["operation"].to_string().as_bytes()
        )
        .is_err()
    );
    let changed = pin_edit(&path, now, "label", "replacement")?;
    submit(&path, &changed, "replacement")?;
    assert_eq!(submit(&path, id, "child")?["status"], "stale");
    assert_eq!(refresh(&path, id)?["status"], "quarantined");
    assert_eq!(refresh(&path, &generic)?["status"], "review");
    assert_eq!(
        show(&path)["snapshot"]["objects"]["other"]["source"],
        "original"
    );
    Ok(())
}

mod exchange;
