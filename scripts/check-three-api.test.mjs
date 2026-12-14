import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { findThreeLeaks } from "./check-three-api.mjs";

function check(source) {
  const file = path.resolve("src/test/virtual-public-api.ts");
  const options = {
    module: ts.ModuleKind.Node16,
    moduleResolution: ts.ModuleResolutionKind.Node16,
    target: ts.ScriptTarget.ES2022,
    strict: true,
    skipLibCheck: true,
    noEmit: true,
  };
  const host = ts.createCompilerHost(options);
  const readFile = host.readFile.bind(host);
  const fileExists = host.fileExists.bind(host);
  host.readFile = (name) => (name === file ? source : readFile(name));
  host.fileExists = (name) => name === file || fileExists(name);
  const program = ts.createProgram([file], options, host);
  expect(ts.getPreEmitDiagnostics(program).map((diagnostic) => diagnostic.messageText)).toEqual([]);
  return findThreeLeaks(program, file);
}

describe("public Three.js type check", () => {
  it("finds aliases, inferred types, nested generic types and inherited members", () => {
    const leaks = check(`
      import { Vector3 as Point, Matrix4, Color, Box3 } from "three";
      type Nested = { callback: (v: Promise<Point[]>) => void };
      class Base { get matrix(): Matrix4 { return new Matrix4(); } }
      export class API extends Base {
        nested!: Nested;
        color = new Color();
        static bounds(): Box3 { return new Box3(); }
      }
    `);
    expect(leaks.map((leak) => leak.type).sort()).toEqual(["Box3", "Color", "Matrix4", "Vector3"]);
  });

  it("ignores internal and private types, and accepts tuple-based public APIs", () => {
    const leaks = check(`
      import { Vector3 } from "three";
      class Internal { value = new Vector3(); }
      export class API {
        private vector = new Vector3();
        protected hidden(): Vector3 { return this.vector; }
        #other = new Vector3();
        getPosition(): [number, number, number] { return [0, 0, 0]; }
      }
      export class FactoryOnly {
        private constructor(value: Vector3) {}
        static create(): FactoryOnly { return new FactoryOnly(new Vector3()); }
      }
      interface Marker<T> {}
      export class MarkerImplementation implements Marker<Vector3> {}
    `);
    expect(leaks.map((leak) => leak.type)).toEqual([]);
  });

  it("finds types in generic constraints, conditional types, setters and base classes", () => {
    const leaks = check(`
      import { Vector3, Matrix4, Color, Object3D } from "three";
      export interface Constraint<T extends Vector3 = Vector3> {}
      export type Conditional<T> = T extends string ? Matrix4 : number;
      export class Setter {
        get value(): number { return 0; }
        set value(v: number | Color) {}
      }
      export class Extended extends Object3D {}
    `);
    expect(leaks.map((leak) => leak.type).sort()).toEqual([
      "Color",
      "Matrix4",
      "Object3D<Object3DEventMap>",
      "Vector3",
    ]);
  });

  it("finds directly re-exported Three.js values and namespace types", () => {
    const leaks = check(`
      export { Vector3 } from "three";
      export type ThreeNamespace = typeof import("three");
    `);
    expect(leaks.length).toBeGreaterThanOrEqual(2);
    expect(leaks.some((leak) => leak.path === "Vector3")).toBe(true);
    expect(leaks.some((leak) => leak.path === "ThreeNamespace")).toBe(true);
  });

  it("finds Three.js types in generic base classes even when unused by their members", () => {
    const leaks = check(`
      import { Vector3 } from "three";
      class Base<T> {}
      export class API extends Base<Vector3> {}
    `);
    expect(leaks.map((leak) => leak.type)).toContain("Vector3");
  });
});
