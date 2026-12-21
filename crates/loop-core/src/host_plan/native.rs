//! HK1 for hosts compiled into the embedding executable. No library loading,
//! filesystem discovery or global registry. The host supplies the executable
//! digest; a project cannot replace the chosen implementation or issue grants.
use super::*;
use serde_json::json;

/// A product may implement this port for its own prepared, immutable application.
/// The application pin identifies the executable Component, not its filename.
/// `config` covers all selected bindings and secondary artifact pins. It does not
/// include live input, secrets, or authority. Use separate grants at launch.
pub struct Selection {
    pub kit: VersionedId,
    pub profile: VersionedId,
    pub application: String,
    pub config: String,
    pub options: Value,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Platform {
    Headless,
    Desktop,
}

impl Platform {
    pub fn kind(self) -> &'static str {
        match self {
            Self::Headless => "headless",
            Self::Desktop => "desktop",
        }
    }
}

/// Explicitly selected code. No serializable HK1 value implements this port.
pub trait NativeKit {
    fn selection(&self) -> Selection;

    /// Resolve through the same HK1 rules and canonical digest as configured kits.
    /// Virtual module names refer to pinned bytes in the embedding process; they
    /// are never opened relative to the project or resolved via a package manager.
    fn plan(
        &self,
        platform: Platform,
        executable_sha256: &str,
    ) -> Result<ResolvedHostPlan, HostPlanError> {
        let Selection {
            kit,
            profile,
            application,
            config,
            options,
        } = self.selection();
        if ![executable_sha256, &application, &config]
            .iter()
            .all(|s| is_hex64(s))
        {
            return Err(HostPlanError::new(
                "E_MODULE",
                "expected native artifact digests",
            ));
        }
        let kind = platform.kind();
        let code = |specifier: &str, export: &str, digest: &str| ModuleRef {
            specifier: specifier.into(),
            export: export.into(),
            sha256: Some(digest.into()),
        };
        let coordinator = code("./host", &kit.id, executable_sha256);
        let guest = code("./application.wasm", &profile.id, &application);
        let modules = [&coordinator, &guest]
            .map(|m| ResolvedModuleRef {
                specifier: m.specifier.clone(),
                export: m.export.clone(),
                sha256: m.sha256.clone().unwrap(),
            })
            .into();
        let host = RuntimeHostProfile {
            key: "application".into(),
            realm: "application".into(),
            profile: profile.clone(),
        };
        let target = InertTarget {
            id: kind.into(),
            application: guest,
            plugins: None,
            kit: InertKit {
                api_version: 1,
                identity: kit,
                kind: kind.into(),
                profile,
                options,
                hosts: vec![host],
                coordinator,
                plugins: vec![],
            },
        };
        let source = ConfigSource {
            manifest: "captured".into(),
        };
        let config_data = InertConfig {
            schema_version: 1,
            source,
            targets: vec![target],
        };
        let inputs = ResolutionInputs {
            target: Some(kind.into()),
            modules,
            source_snapshot_digest: format!("sha256:{application}"),
            config_digest: config,
            lock_digests: vec![],
            toolchain: vec![],
            provenance: json!({"embedded":true,"executedConfig":false}),
            build_recipes: None,
            descriptors: None,
        };
        resolve_host_plan(&config_data, &inputs)
    }
}

/// Re-resolve from the actual kit rather than trusting a receipt supplied by a
/// project. The callback receives the original typed kit and host-owned policy,
/// never a dynamic function name or a fabricated authority from `plan`.
pub fn launch<K: NativeKit, P, T, E: From<HostPlanError>>(
    kit: &K,
    platform: Platform,
    executable_sha256: &str,
    expected_id: &str,
    policy: P,
    start: impl FnOnce(&K, P) -> Result<T, E>,
) -> Result<T, E> {
    if kit.plan(platform, executable_sha256)?.plan_id != expected_id {
        return Err(
            HostPlanError::new("E_PLAN_CHANGED", "native selection changed before launch").into(),
        );
    }
    start(kit, policy)
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Product(u8);
    impl NativeKit for Product {
        fn selection(&self) -> Selection {
            Selection {
                kit: VersionedId {
                    id: "studio:product".into(),
                    version: "1.0.1".into(),
                },
                profile: VersionedId {
                    id: "studio:workbench".into(),
                    version: "1.0.0".into(),
                },
                application: "a".repeat(64),
                config: "c".repeat(64),
                options: json!({"preset":self.0}),
            }
        }
    }
    #[test]
    fn independent_kit_pins_actual_platform_binary_and_options() -> Result<(), HostPlanError> {
        let exe = "f".repeat(64);
        let approved = Product(1).plan(Platform::Desktop, &exe)?;
        assert_eq!(verify_resolved_host_plan(&json!(&approved))?, approved);
        for (choice, platform, binary) in [
            (2, Platform::Desktop, exe.clone()),
            (1, Platform::Headless, exe.clone()),
            (1, Platform::Desktop, "e".repeat(64)),
        ] {
            let denied: Result<(), HostPlanError> = launch(
                &Product(choice),
                platform,
                &binary,
                &approved.plan_id,
                (),
                |_, _| panic!("must not start"),
            );
            assert_eq!(denied.unwrap_err().code, "E_PLAN_CHANGED");
        }
        let n = launch(
            &Product(1),
            Platform::Desktop,
            &exe,
            &approved.plan_id,
            7,
            |kit, grant| Ok::<_, HostPlanError>(grant + kit.0),
        )?;
        assert_eq!(n, 8);
        Ok(())
    }
}
