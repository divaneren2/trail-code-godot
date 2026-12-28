import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildGraph } from "../src/graph/build.js";
import { checkGraph } from "../src/graph/check.js";
import { genericLangOf, isWarm, warmGenericGrammars } from "../src/graph/generic.js";
import { readGodotProjects, resPathToRepoPath } from "../src/graph/godot.js";
import { unsupportedExtensions } from "../src/graph/source-files.js";
import { readGraph, wiringPath } from "../src/graph/write.js";

function fx(layout: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "trail-godot-"));
  for (const [p, content] of Object.entries(layout)) {
    mkdirSync(join(dir, p, ".."), { recursive: true });
    writeFileSync(join(dir, p), content);
  }
  return dir;
}

test("Godot extensions map to bundled grammars and warm cleanly", async () => {
  assert.equal(genericLangOf("scripts/Player.gd")?.name, "gdscript");
  assert.equal(genericLangOf("SCRIPTS/PLAYER.GD")?.name, "gdscript");
  assert.equal(genericLangOf("shaders/water.gdshader")?.name, "gdshader");
  assert.equal(genericLangOf("shaders/common.gdshaderinc")?.name, "gdshader");
  assert.equal(genericLangOf("scenes/main.tscn")?.name, "godot_resource");
  assert.equal(genericLangOf("resources/wheat.tres")?.name, "godot_resource");
  assert.deepEqual(unsupportedExtensions([".gd", ".gdshader", ".gdshaderinc", ".tscn", ".tres"]), []);

  await warmGenericGrammars(["gdscript", "gdshader", "godot_resource"]);
  assert.ok(isWarm("gdscript"));
  assert.ok(isWarm("gdshader"));
  assert.ok(isWarm("godot_resource"));
});

test("resPathToRepoPath and readGodotProjects parse autoloads and main_scene", () => {
  assert.equal(resPathToRepoPath("res://scripts/Game.gd", ""), "scripts/Game.gd");
  assert.equal(resPathToRepoPath("res://scripts/Game.gd", "game"), "game/scripts/Game.gd");
  assert.equal(resPathToRepoPath("res://../escape.gd", ""), null);

  const dir = fx({
    "project.godot": `config_version=5

[application]
config/name="Demo"
run/main_scene="res://scenes/main.tscn"

[autoload]
GameManager="*res://scripts/GameManager.gd"
AudioManager="*res://scripts/AudioManager.gd"
`,
    "subgame/project.godot": `[autoload]
SubState="*res://state.gd"
`,
  });
  try {
    const projects = readGodotProjects(dir, [
      join(dir, "project.godot"),
      join(dir, "subgame/project.godot"),
    ]);
    assert.equal(projects.length, 2);
    // Longest prefix first
    assert.equal(projects[0].dir, "subgame");
    assert.deepEqual(projects[0].autoloads, { SubState: "subgame/state.gd" });
    assert.equal(projects[1].dir, "");
    assert.equal(projects[1].mainScene, "scenes/main.tscn");
    assert.deepEqual(projects[1].autoloads, {
      GameManager: "scripts/GameManager.gd",
      AudioManager: "scripts/AudioManager.gd",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildGraph resolves GDScript symbols, autoloads, preload imports, types, signals, shaders, and scenes", async () => {
  const dir = fx({
    "project.godot": `config_version=5

[application]
run/main_scene="res://scenes/hud.tscn"

[autoload]
GameManager="*res://scripts/GameManager.gd"
`,
    "scripts/GameManager.gd": `extends Node

signal stats_changed

const WATER_COST: int = 1
var gold: int = 100

func add_gold(amount: int) -> void:
\tgold += amount
\tstats_changed.emit()

func notify() -> void:
\temit_signal("stats_changed")
`,
    "scripts/CropData.gd": `class_name CropData
extends Resource

@export var display_name: String = ""

func describe() -> String:
\treturn display_name

class Helper:
\tfunc compute(x: int) -> int:
\t\treturn x * 2
`,
    "scripts/BasePlot.gd": `extends Node3D

func _ready() -> void:
\tpass
`,
    "scripts/CropPlot.gd": `extends "res://scripts/BasePlot.gd"

const SHADER: Shader = preload("res://shaders/water.gdshader")
const ICON: Texture2D = preload("res://assets/icon.png")
const UTIL = preload("res://scripts/Util.gd")

enum State { EMPTY, READY }

var crop_data: CropData = null
var state: State = State.EMPTY

func harvest(unknown_obj) -> void:
\tvar local_temp := 42
\tGameManager.add_gold(GameManager.WATER_COST + local_temp)
\tGameManager.stats_changed.connect(_on_stats)
\tvar data := CropData.new()
\tdata.describe()
\tUTIL.ping()
\tunknown_obj.add_gold(999)
\tself._on_stats()

func _on_stats() -> void:
\tpass
`,
    "scripts/Util.gd": `extends RefCounted

static func ping() -> void:
\tpass
`,
    "scripts/HUD.gd": `extends CanvasLayer

func _on_pressed() -> void:
\tGameManager.add_gold(5)
`,
    "shaders/common.gdshaderinc": `float helper_fn(float x) {
\treturn x * 2.0;
}
`,
    "shaders/water.gdshader": `shader_type spatial;
#include "res://shaders/common.gdshaderinc"

uniform vec3 shallow_color = vec3(0.2, 0.7, 0.9);
varying vec2 uv2;

struct LightInfo {
\tfloat intensity;
};

void fragment() {
\tALBEDO = shallow_color * helper_fn(uv2.x);
}
`,
    "scenes/hud.tscn": `[gd_scene load_steps=2 format=3]

[ext_resource type="Script" path="res://scripts/HUD.gd" id="1_hud"]

[node name="HUD" type="CanvasLayer"]
script = ExtResource("1_hud")

[node name="Button" type="Button" parent="."]

[connection signal="pressed" from="Button" to="." method="_on_pressed"]
`,
    "resources/wheat.tres": `[gd_resource type="Resource" script_class="CropData" load_steps=2 format=3]

[ext_resource type="Script" path="res://scripts/CropData.gd" id="1_script"]

[resource]
script = ExtResource("1_script")
display_name = "Wheat"
`,
  });

  try {
    const result = await buildGraph(dir, { reuse: false });
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.languages, ["gdscript", "gdshader", "godot_resource"]);

    const graph = readGraph(wiringPath(result.contextDir));
    assert.ok(graph);

    const hasNode = (id: string, kind?: string) =>
      graph.nodes.some((n) => n.id === id && (!kind || n.kind === kind));
    const hasEdge = (source: string, relation: string, target: string) =>
      graph.edges.some((e) => e.source === source && e.relation === relation && e.target === target);

    // GDScript definitions (and NO local variable leak!)
    assert.ok(hasNode("scripts/CropData.gd#CropData", "class"));
    assert.ok(hasNode("scripts/CropData.gd#describe", "function"));
    assert.ok(hasNode("scripts/CropData.gd#Helper", "class"));
    assert.ok(hasNode("scripts/CropData.gd#compute", "method"));
    assert.ok(hasNode("scripts/GameManager.gd#stats_changed", "constant"));
    assert.ok(hasNode("scripts/GameManager.gd#WATER_COST", "constant"));
    assert.ok(hasNode("scripts/GameManager.gd#gold", "variable"));
    assert.ok(hasNode("scripts/CropPlot.gd#State", "enum"));
    assert.ok(!graph.nodes.some((n) => n.name === "local_temp"), "local vars inside functions must not leak as nodes");

    // Owner metadata on class_name and inner class members
    assert.equal(graph.nodes.find((n) => n.id === "scripts/CropData.gd#describe")?.owner, "CropData");
    assert.equal(graph.nodes.find((n) => n.id === "scripts/CropData.gd#compute")?.owner, "Helper");

    // Autoload calls & member references (GameManager has NO class_name!)
    assert.ok(
      hasEdge("scripts/CropPlot.gd#harvest", "calls", "scripts/GameManager.gd#add_gold"),
      "GameManager.add_gold() should resolve to autoload script",
    );
    assert.ok(
      hasEdge("scripts/CropPlot.gd#harvest", "references", "scripts/GameManager.gd#WATER_COST"),
      "GameManager.WATER_COST should resolve to autoload constant",
    );
    assert.ok(
      hasEdge("scripts/CropPlot.gd#harvest", "references", "scripts/GameManager.gd#stats_changed"),
      "GameManager.stats_changed.connect() should resolve to autoload signal",
    );
    assert.ok(hasEdge("scripts/GameManager.gd#add_gold", "references", "scripts/GameManager.gd#stats_changed"));
    assert.ok(hasEdge("scripts/GameManager.gd#notify", "references", "scripts/GameManager.gd#stats_changed"));

    // Imports (res:// resolved, assets excluded)
    assert.ok(hasEdge("scripts/CropPlot.gd", "imports", "scripts/BasePlot.gd"));
    assert.ok(hasEdge("scripts/CropPlot.gd", "imports", "shaders/water.gdshader"));
    assert.ok(hasEdge("scripts/CropPlot.gd", "imports", "scripts/Util.gd"));
    assert.ok(!graph.edges.some((e) => e.target.includes("icon.png")), "binary asset preloads should be skipped");

    // Typed calls, preload-bound calls, self calls, constructor refs
    assert.ok(hasEdge("scripts/CropPlot.gd#harvest", "calls", "scripts/CropData.gd#describe"));
    assert.ok(hasEdge("scripts/CropPlot.gd#harvest", "calls", "scripts/Util.gd#ping"));
    assert.ok(hasEdge("scripts/CropPlot.gd#harvest", "calls", "scripts/CropPlot.gd#_on_stats"));
    assert.ok(hasEdge("scripts/CropPlot.gd#harvest", "references", "scripts/CropData.gd#CropData"));
    assert.ok(hasEdge("scripts/CropPlot.gd#crop_data", "references", "scripts/CropData.gd#CropData"));

    // Precision: unknown_obj.add_gold() must NOT create a bogus edge
    assert.equal(
      graph.edges.filter((e) => e.source === "scripts/CropPlot.gd#harvest" && e.relation === "calls" && e.target === "scripts/GameManager.gd#add_gold").length,
      1,
    );
    // Precision: bare call to an engine builtin or unrelated file's method must NOT cross-match
    assert.ok(
      !graph.edges.some((e) => e.source === "scripts/HUD.gd#_on_pressed" && e.relation === "calls" && e.target === "scripts/Util.gd#ping"),
    );

    // GDShader
    assert.ok(hasNode("shaders/water.gdshader#shallow_color", "variable"));
    assert.ok(hasNode("shaders/water.gdshader#uv2", "variable"));
    assert.ok(hasNode("shaders/water.gdshader#LightInfo", "struct"));
    assert.ok(hasNode("shaders/water.gdshader#fragment", "function"));
    assert.ok(hasEdge("shaders/water.gdshader", "imports", "shaders/common.gdshaderinc"));
    assert.ok(hasEdge("shaders/water.gdshader#fragment", "calls", "shaders/common.gdshaderinc#helper_fn"));

    // Scenes (.tscn) and Resources (.tres)
    assert.ok(hasNode("scenes/hud.tscn#HUD", "class"));
    assert.ok(hasEdge("scenes/hud.tscn", "imports", "scripts/HUD.gd"));
    assert.ok(hasEdge("scenes/hud.tscn#HUD", "imports", "scripts/HUD.gd"));
    assert.ok(hasEdge("scenes/hud.tscn#HUD", "calls", "scripts/HUD.gd#_on_pressed"));
    assert.ok(hasEdge("resources/wheat.tres", "imports", "scripts/CropData.gd"));
    assert.ok(hasEdge("resources/wheat.tres", "references", "scripts/CropData.gd#CropData"));

    // project.godot recognized as scope marker
    assert.deepEqual(graph.meta.scopes?.[0].markers, ["project.godot"]);

    // checkGraph stays in sync with buildGraph
    const check = await checkGraph(dir);
    assert.equal(check.ok, true, `checkGraph drift: +${check.added} -${check.removed} ~${check.changed}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
