//! The stock profile admits core WebGPU only. The trusted host supplies both
//! the desired envelope and its ceiling, independently of the application.
use super::{Budget, FUEL, Grants, Instance, Linked, Program, graphics::limit};
use anyhow::{Context, Result, ensure};
use wasmparser::{Parser, Payload};

/// Per-instance limits. Memory is per Wasm linear memory, fuel per start/frame,
/// commands and uploads per batch. Binding slots bound the highest index plus one.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    pub memory_bytes: usize,
    pub fuel: u64,
    pub binding_slots: u32,
    pub resident_bytes: u64,
    pub commands: usize,
    pub upload_bytes: u64,
    pub required_features: wgpu::Features,
}

impl Default for Limits {
    fn default() -> Self {
        let budget = Budget::default();
        Self {
            memory_bytes: 64 << 20,
            fuel: FUEL,
            binding_slots: 16,
            resident_bytes: budget.max_resident_bytes,
            commands: budget.max_commands,
            upload_bytes: budget.max_write_bytes,
            required_features: wgpu::Features::empty(),
        }
    }
}

impl Limits {
    pub(super) fn budget(self) -> Budget {
        Budget {
            max_resident_bytes: self.resident_bytes,
            max_commands: self.commands,
            max_write_bytes: self.upload_bytes,
            ..Budget::default()
        }
    }

    fn check(self, host: Self) -> Result<()> {
        let stock = Self::default();
        macro_rules! check {
            ($($field:ident),*) => {$(
                limit(stringify!($field), self.$field as u64, host.$field.min(stock.$field) as u64)?;
            )*};
        }
        check!(
            memory_bytes,
            fuel,
            binding_slots,
            resident_bytes,
            commands,
            upload_bytes
        );
        ensure!(
            self.required_features.is_empty(),
            "E_GPU_FEATURE: requested={:?} available=[]",
            self.required_features
        );
        Ok(())
    }

    fn check_memory(self, component: &[u8]) -> Result<()> {
        // Include nested provider modules. StoreLimits also bounds later growth.
        for payload in Parser::new(0).parse_all(component) {
            if let Payload::MemorySection(memories) = payload? {
                for memory in memories {
                    let memory = memory?;
                    let page = 1_u64
                        .checked_shl(memory.page_size_log2.unwrap_or(16))
                        .context("E_MEMORY_OVERFLOW")?;
                    let bytes = memory
                        .initial
                        .checked_mul(page)
                        .context("E_MEMORY_OVERFLOW")?;
                    limit("memory_bytes", bytes, self.memory_bytes as u64)?;
                }
            }
        }
        Ok(())
    }
}

impl Instance {
    /// Dry check of the captured closure, grants and stock limits. Device
    /// capabilities are checked again by the session on the selected adapter.
    pub fn check_grants(linked: &Linked, approved_sha256: &str, grants: &Grants) -> Result<()> {
        if linked.program().is_none()
            && linked.importer(super::POINTER).is_none()
            && linked.importer(super::CONTROLLERS).is_none()
        {
            return Self::check_ports(linked, approved_sha256, grants);
        }
        Self::preflight(
            linked,
            approved_sha256,
            grants,
            Limits::default(),
            Limits::default(),
        )
        .map(drop)
    }

    /// No guest execution or GPU allocation. The returned program is data and
    /// cannot be passed as an authorization token to launch_with_limits.
    pub fn preflight(
        linked: &Linked,
        approved_sha256: &str,
        grants: &Grants,
        requested: Limits,
        ceilings: Limits,
    ) -> Result<Option<Program>> {
        let program = Self::check_request(linked, approved_sha256, grants, requested, ceilings)?;
        Self::prepare_component(linked.component())?;
        Ok(program)
    }

    /// Verify the stock GPU Component ABI before issuing linker reflection.
    /// No grants are issued and no guest start function runs.
    pub fn inspect_gpu(linked: &Linked) -> Result<()> {
        ensure!(
            linked.importer(super::GPU).is_some() && linked.program().is_some(),
            "E_GPU_PROGRAM: expected GPU import and program"
        );
        Limits::default().check_memory(linked.component())?;
        Self::prepare_component(linked.component())?;
        Ok(())
    }

    pub(super) fn check_request(
        linked: &Linked,
        approved_sha256: &str,
        grants: &Grants,
        requested: Limits,
        ceilings: Limits,
    ) -> Result<Option<Program>> {
        Self::check_ports(linked, approved_sha256, grants)?;
        requested.check(ceilings)?;
        requested.check_memory(linked.component())?;
        let program = linked
            .program()
            .map(serde_json::from_slice::<Program>)
            .transpose()?;
        if let Some(p) = &program {
            let limits = wgpu::Limits {
                max_bindings_per_bind_group: requested.binding_slots,
                ..Default::default()
            };
            p.validate_for(requested.budget(), &limits)?;
        }
        Ok(program)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reject_wrong_component_abi_before_start() {
        let wrong = r#"
            (core module $m (func (export "frame") (result i32) i32.const 0))
            (core instance $i (instantiate $m))
            (func $frame (result u32) (canon lift (core func $i "frame")))
            (instance (export "loopkit:runtime/application@0.1.0") (export "frame" (func $frame)))"#;
        let gpu = r#"(import "loopkit:runtime/gpu@0.1.0" (instance (export "submit" (func))))"#;
        for (source, expected) in [
            ("(component)".to_owned(), "E_PROFILE_APPLICATION:"),
            (format!("(component {wrong})"), "E_PROFILE_APPLICATION_ABI"),
            (format!("(component {gpu} {wrong})"), "E_PROFILE_IMPORT_ABI"),
        ] {
            let bytes = wat::parse_str(source).unwrap();
            let error = Instance::prepare_component(&bytes)
                .err()
                .expect("invalid ABI");
            assert!(error.to_string().starts_with(expected), "{error:#}");
        }
    }

    #[test]
    fn ceilings_only_tighten() {
        let stock = Limits::default();
        assert_eq!(
            (
                stock.memory_bytes,
                stock.fuel,
                stock.binding_slots,
                stock.resident_bytes,
                stock.commands,
                stock.upload_bytes
            ),
            (64 << 20, 100_000_000, 16, 256 << 20, 4096, 4 << 20)
        );
        stock.check(stock).unwrap();
        for lower in [
            Limits {
                memory_bytes: 1,
                ..stock
            },
            Limits { fuel: 1, ..stock },
            Limits {
                binding_slots: 1,
                ..stock
            },
            Limits {
                resident_bytes: 1,
                ..stock
            },
            Limits {
                commands: 1,
                ..stock
            },
            Limits {
                upload_bytes: 1,
                ..stock
            },
        ] {
            let error = stock.check(lower).unwrap_err().to_string();
            assert!(
                error.contains("requested=") && error.ends_with("available=1"),
                "{error}"
            );
            lower.check(stock).unwrap();
        }
        let raised = Limits {
            fuel: u64::MAX,
            ..stock
        };
        assert!(raised.check(raised).is_err());
        assert!(
            Limits {
                required_features: wgpu::Features::TIMESTAMP_QUERY,
                ..stock
            }
            .check(stock)
            .is_err()
        );
    }

    #[test]
    fn provider_memory_is_checked_without_instantiation() {
        let bytes = wat::parse_str("(component (component (core module (memory 1025))))").unwrap();
        let err = Limits::default().check_memory(&bytes).unwrap_err();
        assert!(
            err.to_string()
                .contains("requested=67174400 available=67108864")
        );
    }
}
