import { describe, expect, test } from "bun:test";
import { Type } from "typebox";
import { manifest } from "../src/manifest";

describe("manifest schemas are typebox 1.x", () => {
  test("settings are a typebox 1.x object", () => {
    expect(Type.IsObject(manifest.settings)).toBe(true);
  });

  test("every implementation's settings are a typebox 1.x object", () => {
    for (const implementation of manifest.implements ?? []) {
      expect({
        contract: implementation.contract,
        isObject: Type.IsObject(implementation.settings),
      }).toEqual({ contract: implementation.contract, isObject: true });
    }
  });

  test("every tool input is a typebox 1.x object or union", () => {
    for (const [name, tool] of Object.entries(manifest.tools ?? {})) {
      expect({
        tool: name,
        recognised: Type.IsObject(tool.input) || Type.IsUnion(tool.input),
      }).toEqual({ tool: name, recognised: true });
    }
  });
});
