//! Non-JIT structural admission only; execution requires separate runtime policy.

use wasmparser::component_types::{ComponentDefinedType, ComponentEntityType, ComponentValType};
use wasmparser::{Encoding, Parser, Payload, PrimitiveValType, Validator, types::Types};

pub(super) const MAX_BYTES: usize = 192 * 1024;

fn byte_list(types: &Types, ty: ComponentValType) -> bool {
    let ComponentValType::Type(id) = ty else {
        return false;
    };
    let ComponentDefinedType::List { element, .. } = &types[id] else {
        return false;
    };
    match element {
        ComponentValType::Primitive(PrimitiveValType::U8) => true,
        ComponentValType::Type(id) => matches!(
            types[*id],
            ComponentDefinedType::Primitive(PrimitiveValType::U8)
        ),
        _ => false,
    }
}

/// Validates the complete binary and checks its top-level component interface.
pub(super) fn admissible(bytes: &[u8]) -> bool {
    if bytes.len() > MAX_BYTES {
        return false;
    }
    let Ok(types) = Validator::new().validate_all(bytes) else {
        return false;
    };

    // Count only the outer component's imports/exports. Nested components and
    // core modules have their own interfaces and must not affect this count.
    let mut depth = 0usize;
    let mut outer_component = false;
    let mut imports = 0u32;
    let mut exports = 0u32;
    for payload in Parser::new(0).parse_all(bytes) {
        let Ok(payload) = payload else { return false };
        match payload {
            Payload::Version { encoding, .. } => {
                if depth == 0 {
                    outer_component = encoding == Encoding::Component;
                }
                depth += 1;
            }
            Payload::End(_) => depth -= 1,
            Payload::ComponentImportSection(s) if depth == 1 => {
                imports = imports.saturating_add(s.count());
            }
            Payload::ComponentExportSection(s) if depth == 1 => {
                exports = exports.saturating_add(s.count());
            }
            _ => {}
        }
    }
    if !outer_component || imports != 0 || exports != 1 {
        return false;
    }
    let Some(item) = types.as_ref().component_item_for_export("invoke-v1") else {
        return false;
    };
    let ComponentEntityType::Func(id) = item.ty else {
        return false;
    };
    let func = &types[id];
    !func.async_
        && func.params.len() == 1
        && byte_list(&types, func.params[0].1)
        && func.result.is_some_and(|ty| byte_list(&types, ty))
}

#[cfg(test)]
mod tests {
    use super::*;
    const ECHO: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/echo.wat"));
    fn binary(wat: &str) -> Vec<u8> {
        wat::parse_str(wat).unwrap()
    }
    fn accepted(wat: &str) -> bool {
        admissible(&binary(wat))
    }

    #[test]
    fn accepts_echo_and_parameter_name_is_irrelevant() {
        assert!(accepted(ECHO));
        assert!(accepted(&ECHO.replace("\"request\"", "\"payload\"")));
        let aliased = ECHO
            .replacen("(component", "(component (type $byte u8)", 1)
            .replace("(list u8)", "(list $byte)");
        assert!(accepted(&aliased));
        assert!(accepted(&ECHO.replacen(
            "(component",
            "(component (component $nested (import \"nested-import\" (func)))",
            1
        )));
    }

    #[test]
    fn rejects_wrong_interfaces() {
        assert!(!accepted(&ECHO.replace("invoke-v1", "wrong-name")));
        assert!(!accepted(&ECHO.replacen(
            "(component",
            "(component\n  (import \"extra\" (func))",
            1
        )));
        assert!(!accepted(&ECHO.replace(
            "(func (export \"invoke-v1\")",
            "(func (export \"invoke-v1\") (export \"extra\")"
        )));
        assert!(!accepted(&ECHO.replace(
            "(param \"request\" (list u8))",
            "(param \"request\" (list u16))"
        )));
        assert!(!accepted(
            &ECHO.replace("(result (list u8))", "(result (list s8))")
        ));
        assert!(!accepted("(component)"));
        assert!(!accepted(
            "(component (core module (export \"invoke-v1\" (func 0)) (func)))"
        ));
        assert!(!accepted(
            "(component (core module $m) (export \"invoke-v1\" (core module $m)))"
        ));
        assert!(!accepted(&ECHO.replace(
            "(param \"request\" (list u8))",
            "(param \"request\" (list u8)) (param \"other\" (list u8))"
        )));
    }

    #[test]
    fn rejects_malformed_or_invalid_binaries() {
        let good = binary(ECHO);
        assert!(!admissible(&[]));
        assert!(!admissible(ECHO.as_bytes()));
        assert!(!admissible(&binary("(module)")));
        assert!(!admissible(&good[..good.len() - 1]));
        let mut trailing = good.clone();
        trailing.push(0xff);
        assert!(!admissible(&trailing));
        // WAT syntax is valid, but the core function's declared result has no value.
        let invalid = ECHO.replace("i32.const 0))", "))");
        assert!(!accepted(&invalid));
    }

    fn leb(mut n: usize) -> Vec<u8> {
        let mut out = Vec::new();
        loop {
            let mut b = (n & 127) as u8;
            n >>= 7;
            if n != 0 {
                b |= 128;
            }
            out.push(b);
            if n == 0 {
                return out;
            }
        }
    }
    #[test]
    fn bounds_largest_paired_component_at_192_kib() {
        let mut bytes = binary(ECHO);
        // Custom section with empty name and padding, reaching the exact limit.
        let body_len = MAX_BYTES - bytes.len() - 4; // id + three-byte LEB
        bytes.push(0);
        bytes.extend(leb(body_len));
        bytes.push(0);
        bytes.resize(MAX_BYTES, 0);
        assert!(admissible(&bytes));
        let mut oversized = binary(ECHO);
        let body_len = MAX_BYTES + 1 - oversized.len() - 4;
        oversized.push(0);
        oversized.extend(leb(body_len));
        oversized.push(0);
        oversized.resize(MAX_BYTES + 1, 0);
        assert!(Validator::new().validate_all(&oversized).is_ok());
        assert!(!admissible(&oversized));
    }
}
