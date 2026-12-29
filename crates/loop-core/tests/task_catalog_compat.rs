//! Keep the original public consumer independent of expanded task discovery.
use loop_core::workspace_preview::{Binding, parse_catalog};

#[test]
fn original_literal_bindings_are_still_constructible() {
    let expected = Binding {
        id: "review".into(),
        provider: "local:dag-check@1".into(),
        profile: None,
    };
    let parsed: Vec<Binding> =
        parse_catalog(r#"{"version":1,"tasks":[{"id":"review","provider":"local:dag-check@1"}]}"#)
            .unwrap();
    assert_eq!(parsed.len(), 1);
    assert_eq!(parsed[0].id, expected.id);
    assert_eq!(parsed[0].provider, expected.provider);
    assert_eq!(parsed[0].profile, expected.profile);
}
