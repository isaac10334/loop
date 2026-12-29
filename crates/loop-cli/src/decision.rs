//! Terminal and JSON evidence. Only a returned guest call proves invocation.
//! No receipt field is consumed as authority.
use serde::Serialize;
use serde_json::{Value, json};

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Decision {
    Inspected,
    Approved,
    Revoked,
    Invoked,
    Denied,
    Unsupported,
    Failed,
}

impl Decision {
    pub fn report(self, mut fields: Value) -> Value {
        fields["schemaVersion"] = json!(1);
        fields["status"] = json!(self);
        fields["invoked"] = match self {
            Self::Invoked => json!(true),
            Self::Failed => Value::Null,
            _ => json!(false),
        };
        fields
    }

    pub fn failure(error: &anyhow::Error) -> Value {
        let message = format!("{error:#}");
        let code = message
            .split(':')
            .next()
            .filter(|s| {
                s.starts_with("E_")
                    && s.bytes()
                        .all(|c| c.is_ascii_uppercase() || c == b'_' || c.is_ascii_digit())
            })
            .unwrap_or("E_RUNTIME");
        let (status, repair) = match code {
            "E_TASK_STALE" | "E_PLAN_CHANGED" | "E_TASK_UNAVAILABLE" => (
                Self::Denied,
                "Review task plan and its unavailable reason. Confirm the authorized inputs before retrying.",
            ),
            "E_EZ_STALE" => (
                Self::Denied,
                "Inspect again with the exact mode and input. Review the new digest before --expect.",
            ),
            "E_CAPABILITY_DENIED" => (
                Self::Denied,
                "Stop on refusal. invoke-v1 cannot supply imports, even with --allow-all.",
            ),
            "E_EZ_UNSUPPORTED" => (
                Self::Unsupported,
                "Check the import-free invoke-v1 signature. For a linked application review its .loop.toml with loop compose.",
            ),
            "E_PROFILE_PORT" | "E_PROFILE_APPLICATION" => (
                Self::Unsupported,
                "Check application exports and stock provider ports with loop compose.",
            ),
            "E_LOOKUP_GRANT" => (
                Self::Denied,
                "Compare loop compose bindings with --lookup NODE:KEY=VALUE. Supply only the operator-approved importer and value.",
            ),
            "E_PROFILE_APPROVAL" | "E_GPU_GRANT" => (
                Self::Denied,
                "Review loop compose, the profile SHA and the exact importer. Request only authorized bindings.",
            ),
            "E_NAMED_MISSING" | "E_NAMED_APPROVAL" | "E_NAMED_CHANGED" | "E_NAMED_STALE" => (
                Self::Denied,
                "Inspect the saved scope if present. Stop until the operator reviews a fresh profile preview.",
            ),
            "E_EZ_FRAME" => (
                Self::Failed,
                "The guest returned. Inspect --mode native before retrying with a new digest.",
            ),
            "E_EZ_INVOKE" | "E_FRAME_TRAP" | "E_FRAME" => (
                Self::Failed,
                "Check guest inputs and limits before retrying. Do not widen grants.",
            ),
            _ => (
                Self::Failed,
                "Check the diagnostic and review the pinned files before retrying.",
            ),
        };
        let mut report =
            status.report(json!({"diagnostics":[{"code":code,"message":message}],"repair":repair}));
        // These diagnostics can only follow a returned call, including a typed guest error.
        if matches!(
            code,
            "E_EZ_FRAME" | "E_FRAME" | "E_FRAME_INVALID" | "E_FRAME_EXHAUSTED"
        ) {
            report["invoked"] = json!(true);
        }
        report
    }
}
