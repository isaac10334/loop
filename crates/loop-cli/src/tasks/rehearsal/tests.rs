use super::*;

fn events(change: impl FnOnce(&mut [Value])) -> Vec<u8> {
    let backup = "c".repeat(64);
    let releases = json!({
        "alpha":{"visibility":"public","digest":"d".repeat(64),"release_id":"a".repeat(32)},
        "beta":{"visibility":"private","digest":"e".repeat(64),"release_id":"b".repeat(32)}
    });
    let mut events = [
        json!({"op":"installed","old":"old","new":"new"}),
        json!({"op":"bootstrapped","schemaVersion":3,"backup":backup,"releases":releases}),
        json!({"op":"canary-refused","digest":"new","health":200,"blob":422}),
        json!({"op":"rollback","digest":"old","backup":backup,"verified":backup}),
        json!({"op":"local-promotion","digest":"new","verified":backup}),
        json!({"op":"fresh-directory","digest":"new","verified":backup}),
        json!({"op":"cleaned","processes":5,"active":0}),
    ];
    change(&mut events);
    let mut prior = Value::Null;
    let mut wire = Vec::new();
    for (i, row) in events.iter_mut().enumerate() {
        row["schema"] = json!(1);
        row["ms"] = json!(i);
        row["seq"] = json!(i);
        row["prior"] = prior;
        row.sort_all_objects();
        prior = json!(format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(row).unwrap())
        ));
        row["id"] = prior.clone();
        row.sort_all_objects();
        serde_json::to_writer(&mut wire, row).unwrap();
        wire.push(b'\n');
    }
    wire
}

#[test]
fn recovery_requires_unbroken_history_and_matching_files() {
    let mut wire = events(|_| {});
    assert!(inspect(&wire, "old", "new").is_some());
    assert!(inspect(&wire, "old", "other").is_none());
    wire.pop();
    assert!(inspect(&wire, "old", "new").is_none());
    wire.push(b'\n');
    wire.extend_from_slice(b"{}\n");
    assert!(inspect(&wire, "old", "new").is_none());
}

#[test]
fn even_rehashed_wrong_effects_are_invalid() {
    for bad in [
        events(|e| e[1]["releases"]["beta"]["visibility"] = json!("public")),
        events(|e| e[2]["blob"] = json!(200)),
        events(|e| e[3]["verified"] = json!("a".repeat(64))),
        events(|e| e[4]["digest"] = json!("rebuilt")),
        events(|e| e.swap(3, 4)),
        events(|e| e[5]["command"] = json!("echo")),
        events(|e| e[6]["active"] = json!(1)),
    ] {
        assert!(inspect(&bad, "old", "new").is_none())
    }
}
