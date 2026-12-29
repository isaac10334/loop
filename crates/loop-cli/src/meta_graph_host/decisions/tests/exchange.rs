use super::*;

fn exchange(writer: &Path, replica: &Path, share: Option<&str>) -> Result<Value> {
    run(
        writer,
        Action::Exchange {
            replica: replica.into(),
            object: "label".into(),
            epoch: 1,
            share: share.map(String::from),
            evidence: share.map(|_| bytes_digest(b"operator checks")),
        },
        &[],
    )
}

fn draft(replica: &Path, text: &str) -> Result<String> {
    Ok(run(replica, Action::Draft, text.as_bytes())?["draft"]
        .as_str()
        .unwrap()
        .into())
}

fn inventory(replica: &Path) -> Result<Value> {
    run(replica, Action::Inventory, &[])
}

#[test]
fn offline_tips_converge_in_both_orders_and_survive_cursor_loss() -> Result<()> {
    let mut outcomes = Vec::new();
    for order in [[0, 1, 0], [1, 0, 1]] {
        let (dir, writer) = store();
        let replica = dir.path().join("peer.db");
        let original = exchange(&writer, &replica, None)?["head"].clone();
        assert!(run(&replica, Action::Show { generation: None }, &[]).is_err());

        // Disconnect the writer while the peer edits three independent tips.
        let parked = dir.path().join("offline.db");
        std::fs::rename(&writer, &parked)?;
        let tips = [
            draft(&replica, "winner")?,
            draft(&replica, "competitor")?,
            draft(&replica, "private work")?,
        ];
        std::fs::rename(parked, &writer)?;
        let mut reviews = [Value::Null, Value::Null];
        for index in order {
            let reply = exchange(&writer, &replica, Some(&tips[index]))?;
            assert_eq!(reply["status"], "review");
            assert!(!reply.to_string().contains("private work"));
            if !reviews[index].is_null() {
                assert_eq!(reviews[index], reply["review"]);
            }
            reviews[index] = reply["review"].clone();
        }
        assert_eq!(show(&writer)["head"], original);
        assert_eq!(
            open(&writer, false)?
                .query_row("SELECT count(*) FROM reviews", [], |r| r.get::<_, i64>(0))?,
            2
        );

        // Lose the reply, reconnect by cursor and retry the same proposal.
        submit(&writer, reviews[0].as_str().unwrap(), "chosen")?;
        let head = show(&writer)["head"].clone();
        assert_eq!(inventory(&replica)?["head"], original);
        assert_eq!(exchange(&writer, &replica, None)?["head"], head);
        let saved = inventory(&replica)?;
        assert_eq!(saved["source"], "winner");
        assert_eq!(saved["head"], head);
        assert_eq!(saved["drafts"].as_array().unwrap().len(), 3);
        let mut summary = Vec::new();
        for (tip, text, status) in [
            (&tips[0], "winner", "accepted"),
            (&tips[1], "competitor", "conflict"),
            (&tips[2], "private work", "private"),
        ] {
            let item = saved["drafts"]
                .as_array()
                .unwrap()
                .iter()
                .find(|d| d["draft"] == tip.as_str())
                .unwrap();
            assert_eq!(item["base"], original);
            assert_eq!(item["source"], text);
            assert_eq!(item["status"], status);
            summary.push(json!([item["base"], item["source"], item["status"]]));
        }
        let pins = saved["pins"].as_array().unwrap();
        assert!(pins.contains(&original) && pins.contains(&head));
        outcomes.push(json!([head, pins, summary]));
        let replay = exchange(&writer, &replica, Some(&tips[0]))?;
        assert_eq!(replay["status"], "accepted");
        assert_eq!(replay["transferred"], 0);
        open(&replica, true)?.execute("DELETE FROM cursor", [])?;
        assert_eq!(exchange(&writer, &replica, None)?["transferred"], 0);
        assert_eq!(inventory(&replica)?, saved);
    }
    assert_eq!(outcomes[0], outcomes[1]);
    Ok(())
}

#[test]
fn missing_payload_never_advances_the_cursor_and_repair_is_selective() -> Result<()> {
    let (dir, writer) = store();
    let replica = dir.path().join("peer.db");
    exchange(&writer, &replica, None)?;
    let before = inventory(&replica)?;
    let id = review(&writer, "second", b"check");
    let next = submit(&writer, &id, "second")?["generation"]
        .as_str()
        .unwrap()
        .to_owned();
    let db = open(&writer, true)?;
    let bytes = snapshot_bytes(&db, &next)?;
    let replace = |data: &[u8]| {
        db.execute(
            "UPDATE generations SET snapshot=?1 WHERE id=?2",
            params![data, next],
        )
    };
    replace(b"")?;
    assert!(exchange(&writer, &replica, None).is_err());
    assert_eq!(inventory(&replica)?, before);
    replace(&bytes)?;
    assert_eq!(exchange(&writer, &replica, None)?["transferred"], 1);
    let saved = inventory(&replica)?;
    let peer = open(&replica, true)?;
    assert_eq!(
        peer.execute("DELETE FROM blobs WHERE source='second'", [])?,
        1
    );
    assert_eq!(exchange(&writer, &replica, None)?["transferred"], 1);
    assert_eq!(inventory(&replica)?, saved);
    assert_eq!(exchange(&writer, &replica, None)?["transferred"], 0);
    Ok(())
}

#[test]
fn only_the_pinned_scope_crosses_and_revocation_blocks_both_directions() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let writer = dir.path().join("writer.db");
    let replica = dir.path().join("peer.db");
    let mut initial = base();
    initial["objects"]["hidden"] =
        json!({"source":"secret","contract":bytes_digest(b"text"),"requires":{}});
    run(&writer, Action::Init, initial.to_string().as_bytes())?;
    exchange(&writer, &replica, None)?;
    let tip = draft(&replica, "offline")?;
    let other = pin_edit(&writer, &initial, "hidden", "new secret")?;
    submit(&writer, &other, "independent")?;
    let reply = exchange(&writer, &replica, Some(&tip))?;
    assert_eq!(reply["status"], "review");
    assert_eq!(reply["transferred"], 0);
    assert!(!reply.to_string().contains("secret"));
    let accepted = submit(&writer, reply["review"].as_str().unwrap(), "rechecked")?;
    assert_eq!(accepted["status"], "accepted");
    assert_eq!(
        show(&writer)["snapshot"]["objects"]["hidden"]["source"],
        "new secret"
    );
    exchange(&writer, &replica, None)?;
    let private = draft(&replica, "still local")?;
    let saved = inventory(&replica)?;
    assert!(!saved.to_string().contains("secret"));
    assert!(!std::fs::read(&replica)?.windows(6).any(|w| w == b"secret"));
    let change_scope = |object: &str, epoch| {
        run(
            &writer,
            Action::Exchange {
                replica: replica.clone(),
                object: object.into(),
                epoch,
                share: None,
                evidence: None,
            },
            &[],
        )
    };
    assert!(change_scope("hidden", 1).is_err());
    let foreign = dir.path().join("foreign.db");
    run(&foreign, Action::Init, initial.to_string().as_bytes())?;
    assert!(exchange(&foreign, &replica, None).is_err());
    run(&writer, Action::Revoke { epoch: 1 }, &[])?;
    assert!(exchange(&writer, &replica, Some(&private)).is_err());
    assert!(exchange(&writer, &replica, None).is_err());
    assert!(change_scope("label", 2).is_err());
    assert_eq!(inventory(&replica)?, saved);
    Ok(())
}

#[test]
fn replay_cannot_roll_back_a_retained_pin_or_replace_pending_evidence() -> Result<()> {
    let (dir, writer) = store();
    let replica = dir.path().join("peer.db");
    exchange(&writer, &replica, None)?;
    let backup = dir.path().join("old.db");
    std::fs::copy(&writer, &backup)?;
    let tip = draft(&replica, "later")?;
    let review = exchange(&writer, &replica, Some(&tip))?;
    assert!(
        run(
            &writer,
            Action::Exchange {
                replica: replica.clone(),
                object: "label".into(),
                epoch: 1,
                share: Some(tip),
                evidence: Some(bytes_digest(b"changed"))
            },
            &[]
        )
        .is_err()
    );
    submit(&writer, review["review"].as_str().unwrap(), "commit")?;
    exchange(&writer, &replica, None)?;
    let saved = inventory(&replica)?;
    assert!(exchange(&backup, &replica, None).is_err());
    assert_eq!(inventory(&replica)?, saved);
    open(&replica, true)?.execute("UPDATE blobs SET source='broken'", [])?;
    assert!(inventory(&replica).is_err());
    assert_eq!(exchange(&writer, &replica, None)?["transferred"], 2);
    assert_eq!(inventory(&replica)?, saved);
    Ok(())
}

#[test]
fn old_evidence_cannot_renew_a_review_after_disjoint_advances() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let writer = dir.path().join("writer.db");
    let replica = dir.path().join("replica.db");
    let mut initial = base();
    initial["objects"]["other"] = initial["objects"]["label"].clone();
    run(&writer, Action::Init, initial.to_string().as_bytes())?;
    exchange(&writer, &replica, None)?;
    let tip = draft(&replica, "pending")?;
    let share = |evidence: &str| {
        run(
            &writer,
            Action::Exchange {
                replica: replica.clone(),
                object: "label".into(),
                epoch: 1,
                share: Some(tip.clone()),
                evidence: Some(bytes_digest(evidence.as_bytes())),
            },
            &[],
        )
    };
    let advance = |name: &str| -> Result<()> {
        let id = pin_edit(&writer, &show(&writer)["snapshot"], "other", name)?;
        assert_eq!(submit(&writer, &id, name)?["status"], "accepted");
        Ok(())
    };
    let one = share("first")?;
    advance("advance1")?;
    let retry = share("first")?;
    assert_eq!(retry["status"], "stale");
    assert_eq!(retry["review"], one["review"]);
    let two = share("second")?;
    assert_eq!(two["status"], "review");
    assert_ne!(two["review"], one["review"]);
    advance("advance2")?;
    for (evidence, original) in [("second", two), ("first", one)] {
        let replay = share(evidence)?;
        assert_eq!(replay["status"], "stale");
        assert_eq!(replay["review"], original["review"]);
    }
    assert_eq!(
        open(&writer, false)?
            .query_row("SELECT count(*) FROM reviews", [], |r| r.get::<_, i64>(0))?,
        4
    );
    let fresh = share("third")?;
    assert_eq!(fresh["status"], "review");
    assert_eq!(
        submit(&writer, fresh["review"].as_str().unwrap(), "accepted")?["status"],
        "accepted"
    );
    Ok(())
}
