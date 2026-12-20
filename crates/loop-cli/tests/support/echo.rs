pub fn fixture(params: &str, entry: &str, start: &str, imports: &str) -> Vec<u8> {
    wat::parse_str(format!(
        r#"(component
        {imports}
        (core module $implementation
            (memory (export "memory") 1)
            (func (export "realloc") (param i32 i32 i32 i32) (result i32) i32.const 16)
            (func (export "invoke") (param i32 i32) (result i32) {entry})
            {start})
        (core instance $instance (instantiate $implementation))
        (func (export "invoke-v1") (param "request" {params}) (result (list u8))
            (canon lift (core func $instance "invoke")
                (memory $instance "memory") (realloc (func $instance "realloc")))))"#
    ))
    .unwrap()
}

pub const ECHO: &str =
    "i32.const 0 local.get 0 i32.store i32.const 4 local.get 1 i32.store i32.const 0";
