; GDShader tags — extends the bundled tree-sitter-gdshader tags.scm with
; uniforms, varyings, and struct kinds.

(function_definition
  declarator: (identifier) @name) @definition.function

(struct_definition
  name: (identifier) @name) @definition.struct

(uniform_declaration
  declarator: (identifier) @name) @definition.variable

(varying_declaration
  declarator: (identifier) @name) @definition.variable

(call_expression
  function: (identifier) @name) @reference.call

(method_expression
  method: (identifier) @name) @reference.call

(type_identifier) @name @reference.class
