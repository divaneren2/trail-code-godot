/**
 * Godot Engine support (GDScript, GDShader, .tscn scenes, .tres resources, project.godot).
 *
 * Runs alongside the breadth tier in `generic.ts` using the bundled WASM grammars
 * (`gdscript`, `gdshader`, `godot_resource`) so no native compilation is needed.
 *
 * What this extracts:
 * - `project.godot`: project roots, `[autoload]` singletons, and `run/main_scene`
 *   so `res://` paths resolve to repo-relative files and `GameManager.foo()` resolves
 *   directly to the autoload script's symbol even when the script has no `class_name`.
 * - GDScript (`.gd`): `class_name` / inner `class` scope ownership, `extends`,
 *   `preload`/`load`/`ResourceLoader.load` imports, `const`/`var`/param/return type
 *   references, receiver-typed member calls (`self`, `super`, `ClassName`, autoloads,
 *   typed variables, `preload`-bound scripts), and signal `emit`/`connect`/`emit_signal`.
 * - GDShader (`.gdshader`, `.gdshaderinc`): `#include` imports (both `res://` and relative).
 * - Godot scenes/resources (`.tscn`, `.tres`): `ext_resource` script/scene/shader/resource
 *   imports, `script_class` references, root/scripted/instanced node definitions, and
 *   `[connection]` signal→method call edges.
 */
import { readFileSync } from "node:fs";
import { basename, dirname, posix } from "node:path";
import { contentHash } from "../util/id.js";
import { relPosix, toPosixPath } from "../util/paths.js";
import type { Kind, NodeV1 } from "./types.js";
import type { RawEdge } from "./extract.js";
import type { TsNode } from "./generic.js";

/** A discovered Godot project rooted at a `project.godot` file. */
export interface GodotProject {
  /** Repo-relative posix directory containing `project.godot` (`""` for repo root). */
  dir: string;
  /** Enabled `[autoload]` singletons: singleton name → repo-relative script path. */
  autoloads: Record<string, string>;
  /** `[application] run/main_scene` as a repo-relative path, when present. */
  mainScene?: string;
}

/** Extensions that represent code, scenes, resources, or shaders (worth linking as `imports`). */
const GODOT_LINK_EXTS = /\.(gd|cs|tscn|tres|res|gdshader|gdshaderinc)$/i;
const SIGNAL_METHODS = new Set(["emit", "connect", "disconnect", "is_connected"]);
const CAPITALIZED_IDENT = /^[A-Z][A-Za-z0-9_]*$/;

/** Minimal quoted-string unwrapper for GDScript / Godot resource literals. */
function unquote(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2 && ((s[0] === '"' && s[s.length - 1] === '"') || (s[0] === "'" && s[s.length - 1] === "'"))) {
    return s.slice(1, -1);
  }
  return s;
}

/** Convert a `res://path/to/file` string into a repo-relative posix path under `projectDir`. */
export function resPathToRepoPath(resPath: string, projectDir: string): string | null {
  const trimmed = resPath.trim();
  if (!trimmed.startsWith("res://")) return null;
  const inner = posix.normalize(toPosixPath(trimmed.slice("res://".length))).replace(/^\/+/, "");
  if (!inner || inner === "." || inner.startsWith("../")) return null;
  return projectDir === "" || projectDir === "." ? inner : posix.join(projectDir, inner);
}

/** Discover every `project.godot` in `repoFiles` and parse its autoloads and main scene. */
export function readGodotProjects(root: string, repoFiles: string[]): GodotProject[] {
  const projects: GodotProject[] = [];
  for (const f of repoFiles) {
    if (basename(f) !== "project.godot") continue;
    let text: string;
    try {
      text = readFileSync(f, "utf8");
    } catch {
      continue;
    }
    const relDir = relPosix(root, dirname(f));
    const dir = relDir === "." ? "" : relDir;
    const autoloads: Record<string, string> = {};
    let mainScene: string | undefined;
    let section = "";

    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith(";")) continue;
      const secMatch = /^\[([^\]]+)\]$/.exec(line);
      if (secMatch) {
        section = secMatch[1].trim();
        continue;
      }
      const kv = /^([A-Za-z0-9_/.-]+)\s*=\s*(.+)$/.exec(line);
      if (!kv) continue;
      const [, key, rawVal] = kv;
      if (section === "autoload") {
        // Enabled autoloads carry a leading `*` inside the quoted value: "*res://scripts/GameManager.gd".
        const val = unquote(rawVal).replace(/^\*/, "");
        const mapped = resPathToRepoPath(val, dir);
        if (mapped) autoloads[key] = mapped;
      } else if (section === "application" && key === "run/main_scene") {
        const mapped = resPathToRepoPath(unquote(rawVal), dir);
        if (mapped) mainScene = mapped;
      }
    }

    projects.push({ dir, autoloads, ...(mainScene ? { mainScene } : {}) });
  }
  // Longest prefix first so a nested Godot project beats a parent one.
  projects.sort((a, b) => b.dir.length - a.dir.length);
  return projects;
}

/** Find the owning Godot project for `file`, if any. */
export function owningGodotProject(file: string, projects: readonly GodotProject[]): GodotProject | null {
  const fpath = toPosixPath(file);
  for (const p of projects) {
    if (p.dir === "" || fpath === p.dir || fpath.startsWith(`${p.dir}/`)) return p;
  }
  return null;
}

/**
 * Resolve a Godot import specifier (`res://...` or a relative shader include) to a
 * repo-relative file node id when present in `byId`; otherwise return the raw specifier.
 */
export function resolveGodotImport(
  spec: string,
  file: string,
  byId: Map<string, NodeV1>,
  projects: readonly GodotProject[],
): string {
  if (spec.startsWith("res://")) {
    const owner = owningGodotProject(file, projects);
    if (owner) {
      const candidate = resPathToRepoPath(spec, owner.dir);
      if (candidate && byId.has(candidate)) return candidate;
    }
    // Fallback: try repo root if no project.godot was discovered (e.g. unit fixtures).
    const rootCandidate = resPathToRepoPath(spec, "");
    if (rootCandidate && byId.has(rootCandidate)) return rootCandidate;
    return spec;
  }
  const dir = posix.dirname(toPosixPath(file));
  const relJoin = posix.normalize(posix.join(dir, spec));
  if (byId.has(relJoin)) return relJoin;
  return spec;
}

function kids(n: TsNode): TsNode[] {
  const out: TsNode[] = [];
  const count = n.namedChildCount ?? 0;
  for (let i = 0; i < count; i++) {
    const c = n.namedChild?.(i);
    if (c) out.push(c);
  }
  return out;
}

function field(n: TsNode | null | undefined, name: string): TsNode | null {
  return n?.childForFieldName?.(name) ?? null;
}

/** If `node` is `preload("res://...")`, `load("res://...")`, or `ResourceLoader.load("res://...")`, return the path. */
function resourceLoadPath(node: TsNode | null | undefined): string | null {
  if (!node) return null;
  if (node.type === "call") {
    const fn = kids(node)[0];
    if (fn?.type !== "identifier" || (fn.text !== "preload" && fn.text !== "load")) return null;
    const args = field(node, "arguments");
    const first = args ? kids(args)[0] : null;
    if (first?.type !== "string") return null;
    return unquote(first.text);
  }
  if (node.type === "attribute") {
    const parts = kids(node);
    if (parts.length === 2 && parts[0].type === "identifier" && parts[0].text === "ResourceLoader" && parts[1].type === "attribute_call") {
      const fn = kids(parts[1])[0];
      if (fn?.text !== "load") return null;
      const args = field(parts[1], "arguments");
      const first = args ? kids(args)[0] : null;
      if (first?.type !== "string") return null;
      return unquote(first.text);
    }
  }
  return null;
}

/** Extract the simple type name from a GDScript `type` node (e.g. `CropData`, `Array[ProductData]`). */
function typeNames(typeNode: TsNode | null | undefined): string[] {
  if (!typeNode || typeNode.type === "inferred_type") return [];
  const out: string[] = [];
  const walk = (n: TsNode): void => {
    if (n.type === "identifier" && CAPITALIZED_IDENT.test(n.text)) {
      out.push(n.text);
      return;
    }
    for (const c of kids(n)) walk(c);
  };
  walk(typeNode);
  return out;
}

/** Primary receiver type name from a GDScript `type` node (ignores generic element types). */
function primaryTypeName(typeNode: TsNode | null | undefined): string | null {
  if (!typeNode || typeNode.type === "inferred_type") return null;
  const first = kids(typeNode)[0];
  if (first?.type === "identifier" && CAPITALIZED_IDENT.test(first.text)) return first.text;
  return null;
}

/** If `node` is `SomeType.new(...)`, return `"SomeType"`. */
function constructorType(node: TsNode | null | undefined): string | null {
  if (!node || node.type !== "attribute") return null;
  const parts = kids(node);
  if (parts.length === 2 && parts[0].type === "identifier" && CAPITALIZED_IDENT.test(parts[0].text) && parts[1].type === "attribute_call") {
    const fn = kids(parts[1])[0];
    if (fn?.text === "new") return parts[0].text;
  }
  return null;
}

interface DefSpan {
  id: string;
  startIndex: number;
  endIndex: number;
}

/**
 * Semantic pass for GDScript (`.gd`).
 *
 * Stamps `owner` / `fqn` on symbols inside `class_name` and inner `class` blocks,
 * emits `extends`, `imports` (for `preload`/`load`/`ResourceLoader.load` and path
 * `extends`), type `references`, receiver-typed member `calls`, and signal edges.
 */
export function extractGdscript(
  root: TsNode,
  rel: string,
  nodes: NodeV1[],
  defs: DefSpan[],
  rawEdges: RawEdge[],
): void {
  const defByStart = new Map(defs.map((d) => [d.startIndex, d]));
  const nodeById = new Map(nodes.map((n) => [n.id, n]));

  const enclosing = (at: number): DefSpan | undefined =>
    defs
      .filter((d) => d.startIndex <= at && at < d.endIndex)
      .sort((a, b) => a.endIndex - a.startIndex - (b.endIndex - b.startIndex))[0];

  // Top-level `class_name` and `extends` apply to the script itself.
  let fileClassName: string | null = null;
  let fileClassId: string | null = null;
  let fileBaseClass: string | null = null;
  const fileSignals = new Set<string>();

  for (const child of kids(root)) {
    if (child.type === "class_name_statement") {
      const nameNode = field(child, "name");
      if (nameNode?.text) {
        fileClassName = nameNode.text;
        const d = defByStart.get(child.startIndex);
        const n = d ? nodeById.get(d.id) : undefined;
        if (n) {
          n.fqn = fileClassName;
          fileClassId = n.id;
        }
      }
    } else if (child.type === "extends_statement") {
      const target = kids(child)[0];
      if (target?.type === "string") {
        const resPath = unquote(target.text);
        if (resPath) {
          rawEdges.push({ source: rel, relation: "imports", specifier: resPath, file: rel });
        }
      } else if (target) {
        const base = target.text.trim();
        if (base) {
          fileBaseClass = base;
          rawEdges.push({ source: fileClassId ?? rel, relation: "extends", name: base, file: rel });
        }
      }
    } else if (child.type === "signal_statement") {
      const nameNode = field(child, "name");
      if (nameNode?.text) fileSignals.add(nameNode.text);
    }
  }

  // Filter out the builtin `preload("res://...")` / `load("res://...")` bare call edges
  // that tags.scm emitted, since they become `imports` edges below instead.
  let hasLoadCall = false;
  let hasLocalLoadDef = false;
  const collectLoadStarts = (n: TsNode): void => {
    if (n.type === "function_definition" && field(n, "name")?.text === "load") {
      hasLocalLoadDef = true;
    }
    if (n.type === "call" && resourceLoadPath(n)) {
      hasLoadCall = true;
    }
    for (const c of kids(n)) collectLoadStarts(c);
  };
  collectLoadStarts(root);
  if (hasLoadCall) {
    for (let i = rawEdges.length - 1; i >= 0; i--) {
      const e = rawEdges[i];
      if (e.relation === "calls" && !e.viaMember && !e.specifier) {
        if (e.name === "preload" || (e.name === "load" && !hasLocalLoadDef)) {
          rawEdges.splice(i, 1);
        }
      }
    }
  }

  interface Scope {
    owner: string | null;
    fqn: string | null;
    baseClass: string | null;
    types: Map<string, string>;
    preloads: Map<string, string>;
    signals: Set<string>;
  }

  const rootScope: Scope = {
    owner: fileClassName,
    fqn: fileClassName,
    baseClass: fileBaseClass,
    types: new Map(),
    preloads: new Map(),
    signals: new Set(fileSignals),
  };
  const scopes: Scope[] = [rootScope];
  const cur = (): Scope => scopes[scopes.length - 1];

  const lookupType = (name: string): string | null => {
    for (let i = scopes.length - 1; i >= 0; i--) {
      const v = scopes[i].types.get(name);
      if (v) return v;
    }
    return null;
  };
  const lookupPreload = (name: string): string | null => {
    for (let i = scopes.length - 1; i >= 0; i--) {
      const v = scopes[i].preloads.get(name);
      if (v) return v;
    }
    return null;
  };
  const hasSignal = (name: string): boolean => {
    for (let i = scopes.length - 1; i >= 0; i--) {
      if (scopes[i].signals.has(name)) return true;
    }
    return false;
  };

  const emitTypeRefs = (sourceId: string, typeNode: TsNode | null | undefined): void => {
    for (const t of typeNames(typeNode)) {
      rawEdges.push({ source: sourceId, relation: "references", name: t, file: rel });
    }
  };

  const recordBinding = (n: TsNode, sourceId: string): void => {
    const nameNode = field(n, "name");
    const typeNode = field(n, "type");
    const valNode = field(n, "value");
    if (typeNode) emitTypeRefs(sourceId, typeNode);
    if (!nameNode?.text) return;

    const loadPath = resourceLoadPath(valNode);
    if (loadPath && GODOT_LINK_EXTS.test(loadPath)) {
      cur().preloads.set(nameNode.text, loadPath);
      return;
    }
    const declaredType = primaryTypeName(typeNode);
    if (declaredType) {
      cur().types.set(nameNode.text, declaredType);
      return;
    }
    const ctor = constructorType(valNode);
    if (ctor) {
      cur().types.set(nameNode.text, ctor);
      return;
    }
    // `var inst := PRELOADED_SCRIPT.new()` inherits the preload target.
    if (valNode?.type === "attribute") {
      const parts = kids(valNode);
      if (parts.length === 2 && parts[0].type === "identifier" && parts[1].type === "attribute_call") {
        const fn = kids(parts[1])[0];
        const preloaded = lookupPreload(parts[0].text);
        if (fn?.text === "new" && preloaded) {
          cur().preloads.set(nameNode.text, preloaded);
        }
      }
    }
  };

  const seenImports = new Set<string>();
  const addImport = (resPath: string): void => {
    if (!GODOT_LINK_EXTS.test(resPath) || seenImports.has(resPath)) return;
    seenImports.add(resPath);
    rawEdges.push({ source: rel, relation: "imports", specifier: resPath, file: rel });
  };

  const visit = (n: TsNode, inInnerClass: boolean): void => {
    const enc = enclosing(n.startIndex);
    const sourceId = enc ? enc.id : rel;

    // Emit imports for any preload/load/ResourceLoader.load of a code/scene/resource/shader file.
    const loadPath = resourceLoadPath(n);
    if (loadPath) addImport(loadPath);

    if (n.type === "class_definition") {
      const nameNode = field(n, "name");
      const innerName = nameNode?.text ?? null;
      const d = defByStart.get(n.startIndex);
      const classNode = d ? nodeById.get(d.id) : undefined;
      const parentScope = cur();
      const fqn = innerName ? (parentScope.fqn ? `${parentScope.fqn}.${innerName}` : innerName) : parentScope.fqn;
      if (classNode && fqn) classNode.fqn = fqn;

      let baseClass: string | null = null;
      const body = field(n, "body");
      const innerSignals = new Set<string>();
      if (body) {
        for (const c of kids(body)) {
          if (c.type === "extends_statement") {
            const target = kids(c)[0];
            if (target?.type === "string") addImport(unquote(target.text));
            else if (target) {
              baseClass = target.text.trim();
              if (baseClass && classNode) {
                rawEdges.push({ source: classNode.id, relation: "extends", name: baseClass, file: rel });
              }
            }
          } else if (c.type === "signal_statement") {
            const sn = field(c, "name");
            if (sn?.text) innerSignals.add(sn.text);
          }
        }
      }

      scopes.push({
        owner: innerName,
        fqn,
        baseClass,
        types: new Map(),
        preloads: new Map(),
        signals: innerSignals,
      });
      if (body) {
        for (const c of kids(body)) visit(c, true);
      }
      scopes.pop();
      return;
    }

    if (n.type === "function_definition") {
      const d = defByStart.get(n.startIndex);
      const fnNode = d ? nodeById.get(d.id) : undefined;
      const scope = cur();
      if (fnNode) {
        if (inInnerClass) fnNode.kind = "method";
        if (scope.owner) fnNode.owner = scope.owner;
      }
      const fnScope: Scope = {
        owner: scope.owner,
        fqn: scope.fqn,
        baseClass: scope.baseClass,
        types: new Map(),
        preloads: new Map(),
        signals: new Set(),
      };
      scopes.push(fnScope);

      const params = field(n, "parameters");
      if (params) {
        for (const p of kids(params)) {
          if (p.type === "typed_parameter" || p.type === "typed_default_parameter") {
            const pName = kids(p).find((c) => c.type === "identifier");
            const pType = field(p, "type");
            if (pType) emitTypeRefs(fnNode?.id ?? sourceId, pType);
            const tName = primaryTypeName(pType);
            if (pName?.text && tName) fnScope.types.set(pName.text, tName);
          }
        }
      }
      const retType = field(n, "return_type");
      if (retType) emitTypeRefs(fnNode?.id ?? sourceId, retType);

      const body = field(n, "body");
      if (body) {
        for (const c of kids(body)) visit(c, inInnerClass);
      }
      scopes.pop();
      return;
    }

    if (n.type === "const_statement" || n.type === "variable_statement") {
      const d = defByStart.get(n.startIndex);
      const varNode = d ? nodeById.get(d.id) : undefined;
      if (varNode && cur().owner) varNode.owner = cur().owner!;
      recordBinding(n, varNode?.id ?? sourceId);
    }

    if (n.type === "call") {
      const fn = kids(n)[0];
      if (fn?.type === "identifier" && fn.text === "emit_signal") {
        const args = field(n, "arguments");
        const first = args ? kids(args)[0] : null;
        if (first?.type === "string") {
          const sigName = unquote(first.text);
          if (sigName && hasSignal(sigName)) {
            rawEdges.push({ source: sourceId, relation: "references", name: sigName, file: rel });
          }
        }
      }
    }

    if (n.type === "attribute") {
      const parts = kids(n);
      if (parts.length >= 2) {
        const recv = parts[0];
        const last = parts[parts.length - 1];
        if (parts.length === 2 && last.type === "attribute_call") {
          const methodName = kids(last)[0]?.text;
          if (methodName) {
            if (recv.type === "identifier") {
              const recvName = recv.text;
              if (recvName === "self") {
                if (cur().owner) {
                  rawEdges.push({ source: sourceId, relation: "calls", file: rel, name: methodName, viaMember: true, recvType: cur().owner! });
                } else {
                  rawEdges.push({ source: sourceId, relation: "calls", file: rel, name: methodName });
                }
              } else if (recvName === "super") {
                if (cur().baseClass) {
                  rawEdges.push({ source: sourceId, relation: "calls", file: rel, name: methodName, viaMember: true, recvType: cur().baseClass! });
                }
              } else if (hasSignal(recvName) && SIGNAL_METHODS.has(methodName)) {
                rawEdges.push({ source: sourceId, relation: "references", file: rel, name: recvName });
              } else if (lookupPreload(recvName)) {
                rawEdges.push({ source: sourceId, relation: "calls", file: rel, specifier: lookupPreload(recvName)!, name: methodName });
              } else if (lookupType(recvName)) {
                rawEdges.push({ source: sourceId, relation: "calls", file: rel, name: methodName, viaMember: true, recvType: lookupType(recvName)! });
              } else if (CAPITALIZED_IDENT.test(recvName)) {
                // Static call, autoload singleton (`GameManager.add_gold`), or constructor (`CropData.new`).
                if (methodName === "new") {
                  rawEdges.push({ source: sourceId, relation: "references", file: rel, name: recvName });
                }
                rawEdges.push({ source: sourceId, relation: "calls", file: rel, name: methodName, viaMember: true, recvType: recvName });
              }
            }
          }
        } else if (parts.length === 2 && recv.type === "identifier" && last.type === "identifier" && CAPITALIZED_IDENT.test(recv.text)) {
          // Constant/signal access on an autoload or class: `GameManager.WATER_COST`, `GameManager.stats_changed`.
          rawEdges.push({ source: sourceId, relation: "references", file: rel, name: last.text, viaMember: true, recvType: recv.text });
        } else if (parts.length === 3 && recv.type === "identifier" && parts[1].type === "identifier" && last.type === "attribute_call" && CAPITALIZED_IDENT.test(recv.text)) {
          // e.g. `GameManager.stats_changed.connect(_on_stats_changed)`
          const methodName = kids(last)[0]?.text;
          if (methodName && SIGNAL_METHODS.has(methodName)) {
            rawEdges.push({ source: sourceId, relation: "references", file: rel, name: parts[1].text, viaMember: true, recvType: recv.text });
          }
        }
      }
    }

    for (const c of kids(n)) visit(c, inInnerClass);
  };

  visit(root, false);
}

/** Extract `#include "res://..."` and `#include "local.gdshaderinc"` from GDShader. */
export function extractGdshader(root: TsNode, rel: string, rawEdges: RawEdge[]): void {
  const visit = (n: TsNode): void => {
    if (n.type === "preproc_include") {
      const pathNode = field(n, "path");
      const raw = pathNode ? unquote(pathNode.text) : "";
      if (raw) {
        rawEdges.push({ source: rel, relation: "imports", specifier: raw, file: rel });
      }
    }
    for (const c of kids(n)) visit(c);
  };
  visit(root);
}

/** Parse attributes (`key="value"`) on a `[section ...]` header node in `godot_resource`. */
function sectionAttrs(section: TsNode): { header: string; attrs: Record<string, string> } {
  const header = kids(section)[0]?.text ?? "";
  const attrs: Record<string, string> = {};
  for (const c of kids(section)) {
    if (c.type !== "attribute") continue;
    const [k, v] = kids(c);
    if (k && v) attrs[k.text] = unquote(v.text);
  }
  return { header, attrs };
}

/** Parse `ExtResource("id")` from a property value node. */
function extResourceId(propValue: TsNode | null | undefined): string | null {
  if (!propValue || propValue.type !== "constructor") return null;
  const [fn, args] = kids(propValue);
  if (fn?.text !== "ExtResource" || !args) return null;
  const first = kids(args)[0];
  return first ? unquote(first.text) : null;
}

/**
 * Extract nodes and edges from Godot `.tscn` (scene) and `.tres` (resource) files.
 *
 * Keeps the graph compact and high-signal:
 * - Emits `imports` for code/scene/resource/shader `[ext_resource]` entries.
 * - Emits `references` for `[gd_resource script_class="..."]`.
 * - Emits a node for the root `[node]` and any `[node]` with a script or scene instance.
 * - Emits `calls` edges for `[connection signal=... from=... to=... method=...]` pointing
 *   at the attached script when resolved via `ext_resource`.
 */
export function extractGodotResource(
  root: TsNode,
  rel: string,
  nodes: NodeV1[],
  rawEdges: RawEdge[],
): void {
  const extById = new Map<string, { type: string; path: string }>();
  const nodeScriptByPath = new Map<string, string>();
  const minted = new Set<string>([rel]);
  const isScene = rel.toLowerCase().endsWith(".tscn");

  let rootNodeName = "";
  let rootNodeId: string | null = null;
  const pendingConnections: Array<{ signal: string; from: string; to: string; method: string; row: number }> = [];

  const mint = (name: string): string => {
    const base = `${rel}#${name}`;
    let id = base;
    let n = 2;
    while (minted.has(id)) id = `${base}~${n++}`;
    minted.add(id);
    return id;
  };

  for (const section of kids(root)) {
    if (section.type !== "section") continue;
    const { header, attrs } = sectionAttrs(section);

    if (header === "gd_resource") {
      if (attrs.script_class) {
        rawEdges.push({ source: rel, relation: "references", name: attrs.script_class, file: rel });
      }
      continue;
    }

    if (header === "ext_resource") {
      const path = attrs.path;
      const id = attrs.id;
      if (path) {
        if (id) extById.set(id, { type: attrs.type ?? "", path });
        if (GODOT_LINK_EXTS.test(path)) {
          rawEdges.push({ source: rel, relation: "imports", specifier: path, file: rel });
        }
      }
      continue;
    }

    if (header === "node" && isScene) {
      const name = attrs.name ?? "Node";
      const parent = attrs.parent;
      const isRoot = parent === undefined;
      if (isRoot) rootNodeName = name;

      const nodePath = isRoot ? "." : parent === "." ? name : `${parent}/${name}`;
      let scriptPath: string | null = null;
      for (const c of kids(section)) {
        if (c.type !== "property") continue;
        const [pathNode, valNode] = kids(c);
        if (pathNode?.text === "script") {
          const eid = extResourceId(valNode);
          if (eid && extById.get(eid)?.path) scriptPath = extById.get(eid)!.path;
        }
      }
      if (scriptPath) nodeScriptByPath.set(nodePath, scriptPath);

      const hasInstance = !!attrs.instance && attrs.instance.includes("ExtResource");
      if (isRoot || scriptPath || hasInstance) {
        const nodeId = mint(name);
        if (isRoot) rootNodeId = nodeId;
        const parts = [`node "${name}"`];
        if (attrs.type) parts.push(`(${attrs.type})`);
        if (scriptPath) parts.push(`-> ${scriptPath}`);
        nodes.push({
          id: nodeId,
          name,
          kind: "class" as Kind,
          path: rel,
          span: `L${section.startPosition.row + 1}-L${section.endPosition.row + 1}`,
          signature: parts.join(" "),
          exported: true,
          origin: "generic",
          body_hash: contentHash(section.text),
          body_text: section.text.replace(/\s+/g, " ").slice(0, 5000),
          summary_state: "pending",
          summary: null,
          crux: null,
        });
        if (scriptPath) {
          rawEdges.push({ source: nodeId, relation: "imports", specifier: scriptPath, file: rel });
        }
      }
      continue;
    }

    if (header === "resource" && !isScene) {
      let scriptPath: string | null = null;
      for (const c of kids(section)) {
        if (c.type !== "property") continue;
        const [pathNode, valNode] = kids(c);
        if (pathNode?.text === "script") {
          const eid = extResourceId(valNode);
          if (eid && extById.get(eid)?.path) scriptPath = extById.get(eid)!.path;
        }
      }
      if (scriptPath) {
        rawEdges.push({ source: rel, relation: "imports", specifier: scriptPath, file: rel });
      }
      continue;
    }

    if (header === "connection" && attrs.method) {
      pendingConnections.push({
        signal: attrs.signal ?? "",
        from: attrs.from ?? ".",
        to: attrs.to ?? ".",
        method: attrs.method,
        row: section.startPosition.row,
      });
    }
  }

  for (const conn of pendingConnections) {
    const targetScript = nodeScriptByPath.get(conn.to) ?? (conn.to === "." && rootNodeName ? nodeScriptByPath.get(".") : undefined);
    const sourceId = rootNodeId ?? rel;
    if (targetScript) {
      rawEdges.push({ source: sourceId, relation: "calls", file: rel, specifier: targetScript, name: conn.method });
    }
  }
}
