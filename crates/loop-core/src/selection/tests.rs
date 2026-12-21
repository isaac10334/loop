use super::*;
use serde_json::{Value, json};

fn fixture() -> Value {
    let pin = bytes_digest(b"text-v1");
    let text = json!({"source":"", "contract":pin, "requires":{}});
    let mut s = json!({"authority":"studio", "policy":bytes_digest(b"review"), "byte_limit":6,
        "objects":{"render":text,"controls":text,"description":text,"panel":text,"site":text}});
    s["objects"]["panel"]["requires"] = json!({"render":pin,"controls":pin});
    s["objects"]["site"]["requires"] = json!({"panel": pin});
    s
}
fn run(s: &Value, op: Value) -> Result<Value> {
    let input = json!({"format":FORMAT,"snapshot":s,"operation":op});
    Ok(serde_json::from_slice(&evaluate(&serde_json::to_vec(&input).unwrap())?).unwrap())
}
fn propose(s: &Value, object: &str, source: &str) -> Value {
    run(s, json!({"op":"propose","object":object,"source":source})).unwrap()["proposal"].take()
}
fn preview(s: &Value, proposals: Value) -> Result<Value> {
    run(s, json!({"op":"preview","proposals":proposals}))
}

fn pick(local: &Value, object: &str, source: &str) -> Value {
    let mut upstream = fixture();
    upstream["objects"][object]["source"] = json!(source);
    json!({"op":"pick","original":fixture(),"upstream":upstream,"object":object,
        "destination":snapshot_generation(local.to_string().as_bytes()).unwrap(),"origin":bytes_digest(b"release")})
}

#[test]
fn stored_operations_have_independent_limits_and_candidates_must_fit() {
    let mut base = fixture();
    base["byte_limit"] = json!(MAX_INPUT);
    let free = MAX_INPUT - serde_json::to_vec(&base).unwrap().len();
    base["objects"]["render"]["source"] = json!("a".repeat(free));
    let snapshot = serde_json::to_vec(&base).unwrap();
    assert_eq!(snapshot.len(), MAX_INPUT);
    let preview = |key: &str| {
        let op = json!({"op":"propose","object":key,"source":"ok"});
        let result = evaluate_stored(&snapshot, &serde_json::to_vec(&op).unwrap()).unwrap();
        let proposal: Value = serde_json::from_slice(&result).unwrap();
        let operation = json!({"op":"preview","proposals":[proposal["proposal"]]});
        evaluate_stored(&snapshot, &serde_json::to_vec(&operation).unwrap())
    };
    assert!(preview("render").is_ok());
    assert!(preview("controls").is_err());
}

#[test]
fn picks_preserve_customization_and_refuse_local_divergence() {
    let mut local = fixture();
    local["authority"] = json!("fork");
    local["objects"]["controls"]["source"] = json!("mine");
    local["objects"]["controls"]["parent"] = json!(bytes_digest(b"prior customization"));
    let mut op = pick(&local, "render", "ok");
    op["upstream"]["objects"]["controls"]["source"] = json!("new");
    let result = run(&local, op.clone()).unwrap();
    assert_eq!(result["affected"], json!(["panel", "render", "site"]));
    let candidate = &result["candidate"];
    assert_eq!(
        candidate["objects"]["controls"],
        local["objects"]["controls"]
    );
    assert_eq!(candidate["objects"]["render"]["source"], "ok");
    assert_eq!(candidate["authority"], "fork");
    assert!(matches!(
        run(candidate, op.clone()),
        Err(Refusal::Stale { .. })
    ));
    op["destination"] = result["generation"].clone();
    let noop = run(candidate, op).unwrap();
    assert_eq!(noop["status"], "unchanged");
    assert!(noop.get("candidate").is_none());
    assert!(matches!(
        run(&local, pick(&local, "controls", "new")),
        Err(Refusal::Changed { .. })
    ));
    assert!(matches!(
        run(&local, pick(&local, "render", "abc")),
        Err(Refusal::Budget { .. })
    ));
}

#[test]
fn picks_check_transitive_payloads_and_authority_before_noop() {
    let mut local = fixture();
    local["authority"] = json!("fork");
    local["objects"]["render"]["source"] = json!("mine");
    for text in ["", "x"] {
        let op = pick(&local, "site", text);
        assert!(matches!(run(&local,op),Err(Refusal::Changed{object,..}) if object=="render"));
    }
    let mut op = pick(&local, "controls", "x");
    op["upstream"]["authority"] = json!("other");
    assert!(matches!(run(&local, op), Err(Refusal::Changed { .. })));
    let mut op = pick(&local, "controls", "x");
    op["origin"] = json!("latest");
    assert!(matches!(run(&local, op), Err(Refusal::Invalid)));
    let mut op = pick(&local, "controls", "x");
    op["activate"] = json!(true);
    assert!(matches!(run(&local, op), Err(Refusal::Invalid)));
}

#[test]
fn comparison_preserves_identity_and_traces_both_graphs() {
    let old = fixture();
    let mut new = old.clone();
    let compare = |s: &Value| run(s, json!({"op":"compare", "original":old}));
    let same = compare(&old).unwrap();
    assert_eq!(same["from"], same["to"]);
    assert_eq!(same["affected"], json!([]));
    new["objects"]["render"]["source"] = json!("hidden");
    let report = compare(&new).unwrap();
    assert_eq!(report["changes"], json!({"render":["source"]}));
    assert_eq!(report["affected"], json!(["panel", "render", "site"]));
    assert_eq!(
        report["before_via"],
        json!({"panel":"render","site":"panel"})
    );
    assert_eq!(report["after_via"], report["before_via"]);
    assert!(!report.to_string().contains("hidden"));
    let raw = compare_snapshots(old.to_string().as_bytes(), new.to_string().as_bytes()).unwrap();
    assert_eq!(serde_json::from_slice::<Value>(&raw).unwrap(), report);
    let removed = new["objects"]
        .as_object_mut()
        .unwrap()
        .remove("render")
        .unwrap();
    assert!(matches!(compare(&new), Err(Refusal::Missing { .. })));
    new["objects"]["renamed"] = removed;
    let deps = new["objects"]["panel"]["requires"].as_object_mut().unwrap();
    let pin = deps.remove("render").unwrap();
    deps.insert("renamed".into(), pin);
    let changed = compare(&new).unwrap();
    assert_eq!(
        changed["changes"],
        json!({"render":["removed"],"renamed":["added"],"panel":["requires"]})
    );
    assert_eq!(
        changed["affected"],
        json!(["panel", "renamed", "render", "site"])
    );
}

#[test]
fn comparison_rejects_unresolved_contracts_and_widens_global_changes() {
    let old = fixture();
    let mut new = old.clone();
    let compare = |s: &Value| run(s, json!({"op":"compare", "original":old}));
    let contract = json!(bytes_digest(b"next"));
    new["objects"]["controls"]["contract"] = contract.clone();
    assert!(matches!(compare(&new), Err(Refusal::Contract { .. })));
    new["objects"]["panel"]["requires"]["controls"] = contract;
    assert_eq!(
        compare(&new).unwrap()["changes"],
        json!({"controls":["contract"],"panel":["requires"]})
    );
    for (key, value) in [
        ("authority", json!("other")),
        ("policy", json!(bytes_digest(b"new"))),
        ("byte_limit", json!(7)),
    ] {
        let mut next = old.clone();
        next[key] = value;
        let report = compare(&next).unwrap();
        assert_eq!(report["global"], json!([key]));
        assert_eq!(report["affected"].as_array().unwrap().len(), 5);
    }
}

#[test]
fn independent_views_compose_in_any_order_and_retain_exact_source() {
    let s = fixture();
    let a = propose(&s, "render", "é");
    let b = propose(&s, "controls", "\r\n");
    let both = preview(&s, json!([a, b])).unwrap();
    assert_eq!(both, preview(&s, json!([b, a, a])).unwrap());
    assert_eq!(
        both["affected"],
        json!(["controls", "panel", "render", "site"])
    );
    assert_eq!(both["bytes"], 4);
    let candidate = &both["candidate"];
    assert_eq!(candidate["objects"]["controls"]["source"], "\r\n");
    assert!(is_valid_digest(
        candidate["objects"]["render"]["parent"].as_str().unwrap()
    ));
    assert_eq!(candidate["objects"]["site"]["parent"], Value::Null);
    let next = propose(candidate, "controls", "next");
    assert_eq!(next["base"], both["generation"]);
    assert!(matches!(
        preview(candidate, json!([a])),
        Err(Refusal::Stale { .. })
    ));
}

#[test]
fn recheck_preserves_disjoint_content_but_never_a_stale_read_or_budget() {
    let s = fixture();
    let a = propose(&s, "render", "abc");
    let current = preview(&s, json!([a])).unwrap()["candidate"].take();
    let recheck = |candidate: &Value, p: &Value| {
        run(
            candidate,
            json!({"op":"recheck","original":s,"proposals":[p]}),
        )
    };
    let b = propose(&s, "controls", "def");
    let after = recheck(&current, &b).unwrap();
    assert_eq!(
        after["generation"],
        preview(&s, json!([a, b])).unwrap()["generation"]
    );
    assert_ne!(
        after["selection"],
        preview(&s, json!([b])).unwrap()["selection"]
    );
    assert!(
        matches!(recheck(&current,&propose(&s,"site","x")),Err(Refusal::Changed{object,..}) if object=="render")
    );
    assert!(matches!(
        recheck(&current, &propose(&s, "controls", "defg")),
        Err(Refusal::Budget { .. })
    ));
    let mut new_edge = current.clone();
    new_edge["objects"]["description"]["requires"] = json!({"controls":bytes_digest(b"text-v1")});
    assert!(matches!(
        recheck(&new_edge, &b),
        Err(Refusal::Changed { .. })
    ));
}

#[test]
fn collisions_and_transitive_hazards_have_no_winner() {
    let s = fixture();
    let a = propose(&s, "render", "a");
    let b = propose(&s, "render", "b");
    let c = propose(&s, "site", "c");
    let conflict = preview(&s, json!([a, b])).unwrap_err();
    assert!(matches!(conflict, Refusal::Collision { .. }));
    assert_eq!(
        conflict.to_string(),
        preview(&s, json!([b, a])).unwrap_err().to_string()
    );
    for pair in [json!([a, c]), json!([c, a])] {
        assert!(
            matches!(preview(&s,pair),Err(Refusal::Hazard{writer,reader,..}) if writer==a["id"] && reader==c["id"])
        );
    }
}

#[test]
fn pairwise_success_does_not_authorize_a_triple() {
    let s = fixture();
    let a = propose(&s, "render", "abc");
    let b = propose(&s, "controls", "def");
    let c = propose(&s, "description", "ghi");
    for items in [
        json!([a]),
        json!([b]),
        json!([c]),
        json!([a, b]),
        json!([b, c]),
        json!([a, c]),
    ] {
        preview(&s, items).unwrap();
    }
    assert!(matches!(
        preview(&s, json!([a, b, c])),
        Err(Refusal::Budget { bytes: 9, limit: 6 })
    ));
    let fixed = propose(&s, "description", "");
    preview(&s, json!([a, b, fixed])).unwrap();
}

#[test]
fn graph_policy_and_authority_are_not_display_metadata() {
    let s = fixture();
    let a = propose(&s, "render", "a");
    for (field, value) in [
        ("authority", json!("fork")),
        ("policy", json!(bytes_digest(b"revoked"))),
        ("byte_limit", json!(9)),
    ] {
        let mut changed = s.clone();
        changed[field] = value;
        assert!(matches!(
            preview(&changed, json!([a])),
            Err(Refusal::Stale { .. })
        ));
    }
    let mut added = s.clone();
    added["objects"]["description"]["requires"] = json!({"render":bytes_digest(b"text-v1")});
    assert!(matches!(
        preview(&added, json!([a])),
        Err(Refusal::Stale { .. })
    ));
    let mut removed = s.clone();
    removed["objects"].as_object_mut().unwrap().remove("render");
    assert!(matches!(
        preview(&removed, json!([a])),
        Err(Refusal::Missing { .. })
    ));
    let mut changed = s.clone();
    changed["objects"]["render"]["contract"] = json!(bytes_digest(b"other"));
    assert!(matches!(
        preview(&changed, json!([a])),
        Err(Refusal::Contract { .. })
    ));
}

#[test]
fn successor_binds_both_writes_and_rechecks_the_entire_selection() {
    let s = fixture();
    let a = propose(&s, "render", "one");
    let b = propose(&s, "render", "two");
    let controls = propose(&s, "controls", "xyz");
    let resolve = |x: &Value, y: &Value, source: &str| {
        run(
            &s,
            json!({"op":"resolve","conflicts":[x,y],"source":source}),
        )
        .map(|mut out| out["proposal"].take())
    };
    let r = resolve(&a, &b, "one").unwrap();
    assert_eq!(r, resolve(&b, &a, "one").unwrap());
    assert_ne!(a["id"], r["id"]);
    assert!(matches!(resolve(&a, &a, "x"), Err(Refusal::NotConflict)));
    assert!(matches!(
        resolve(&a, &controls, "x"),
        Err(Refusal::NotConflict)
    ));
    assert!(matches!(resolve(&r, &b, "x"), Err(Refusal::Invalid)));
    let other = resolve(&a, &b, "both").unwrap();
    for conflict in [&a, &b, &other] {
        assert!(matches!(
            preview(&s, json!([r, conflict])),
            Err(Refusal::Collision { .. })
        ));
    }
    let combined = preview(&s, json!([r, controls])).unwrap();
    assert_eq!(combined["bytes"], 6);
    assert_eq!(
        combined["affected"],
        json!(["controls", "panel", "render", "site"])
    );
    assert!(matches!(
        preview(&s, json!([other, controls])),
        Err(Refusal::Budget { .. })
    ));
    let site = propose(&s, "site", "z");
    assert!(matches!(
        preview(&s, json!([r, site])),
        Err(Refusal::Hazard { .. })
    ));
    let next = preview(&s, json!([controls])).unwrap();
    assert!(matches!(
        run(
            &next["candidate"],
            json!({"op":"recheck","original":s,"proposals":[r]})
        ),
        Err(Refusal::Stale { .. })
    ));
    assert!(matches!(
        run(
            &next["candidate"],
            json!({"op":"resolve","conflicts":[a,b],"source":"x"})
        ),
        Err(Refusal::Stale { .. })
    ));
    let mut fake = r.clone();
    fake["resolves"][0]["source"] = json!("edited");
    assert!(matches!(preview(&s, json!([fake])), Err(Refusal::Tampered)));
    let mut stripped = r;
    stripped.as_object_mut().unwrap().remove("resolves");
    assert!(matches!(
        preview(&s, json!([stripped])),
        Err(Refusal::Tampered)
    ));
}

#[test]
fn malformed_and_forged_records_do_not_participate() {
    let s = fixture();
    let a = propose(&s, "render", "a");
    let mut fake = a.clone();
    fake["source"] = json!("b");
    assert!(matches!(
        preview(&s, json!([a, fake])),
        Err(Refusal::Tampered)
    ));
    fake["grant"] = json!("network");
    assert!(matches!(preview(&s, json!([fake])), Err(Refusal::Invalid)));
    assert!(evaluate(&vec![b' '; MAX_INPUT + 1]).is_err());
    let original =
        json!({"format":FORMAT,"snapshot":s,"operation":{"op":"preview","proposals":[a]}})
            .to_string();
    let duplicate = original.replace("\"op\":", r#""\u006fp":"preview","op":"#);
    assert_ne!(original, duplicate);
    assert!(evaluate(duplicate.as_bytes()).is_err());
}
