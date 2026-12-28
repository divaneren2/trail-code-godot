; GDScript tags — tree-sitter tags convention (@definition.<kind> + @name + @reference.call).
; Semantic extraction (class_name/extends/preload/load/autoload/typed member calls/signals)
; runs in src/graph/godot.ts's extractGdscript pass.

(class_name_statement
  name: (name) @name) @definition.class

(class_definition
  name: (name) @name) @definition.class

(function_definition
  name: (name) @name) @definition.function

(enum_definition
  name: (name) @name) @definition.enum

(signal_statement
  name: (name) @name) @definition.constant

(source
  (const_statement
    name: (name) @name) @definition.constant)

(class_body
  (const_statement
    name: (name) @name) @definition.constant)

(source
  (variable_statement
    name: (name) @name) @definition.variable)

(class_body
  (variable_statement
    name: (name) @name) @definition.variable)

; Bare function calls only; attribute_call (obj.method()) is handled by
; extractGdscript so receiver-typed resolution stays precise.
(call
  (identifier) @name) @reference.call
