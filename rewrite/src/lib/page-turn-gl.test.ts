import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  chooseTurnMode,
  createPageGrid,
  createPageTurnRenderer,
  curlSettings,
  deformPageVertex,
  pageTurnEase,
  type CurlParameters,
  type RendererOptions,
  type TurnDirection,
  type Vec3,
} from "./page-turn-gl";

const directions: TurnDirection[] = ["forward", "tab-down", "tab-up", "back"];
const base = { width: 968, height: 688 };
const near = (a: number, b: number, epsilon = 1e-7) =>
  assert.ok(Math.abs(a - b) < epsilon, `${a} != ${b}`);
const subtract = (a: Vec3, b: Vec3): Vec3 => [
  a[0] - b[0],
  a[1] - b[1],
  a[2] - b[2],
];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

describe("subdivided paper mesh", () => {
  test("64 by 48 segments produce 3,185 vertices and 6,144 nondegenerate triangles", () => {
    const grid = createPageGrid();
    assert.equal(grid.uv.length, 3185 * 2);
    assert.equal(grid.normals.length, 3185 * 3);
    assert.equal(grid.indices.length, 6144 * 3);
    assert.equal(Math.max(...grid.indices), 3184);
    for (let i = 0; i < grid.indices.length; i += 3) {
      const [a, b, c] = grid.indices.slice(i, i + 3);
      for (const index of [a, b, c]) assert.ok(index >= 0 && index < 3185);
      const area =
        (grid.uv[b * 2] - grid.uv[a * 2]) *
          (grid.uv[c * 2 + 1] - grid.uv[a * 2 + 1]) -
        (grid.uv[b * 2 + 1] - grid.uv[a * 2 + 1]) *
          (grid.uv[c * 2] - grid.uv[a * 2]);
      assert.ok(
        area < 0,
        "Clockwise UV becomes front-facing with screen Y inverted",
      );
    }
    for (let i = 0; i < grid.normals.length; i += 3)
      assert.deepEqual([...grid.normals.slice(i, i + 3)], [0, 0, 1]);
  });
  test("invalid segment counts cannot overflow the index buffer", () => {
    for (const [x, y] of [
      [0, 1],
      [-1, 2],
      [1.5, 2],
      [256, 256],
      [NaN, 2],
    ])
      assert.throws(() => createPageGrid(x, y), RangeError);
    assert.equal(createPageGrid(1, 1).indices.length, 6);
  });
});

describe("arc-length preserving book curl", () => {
  for (const direction of directions) {
    test(`${direction} has an exact flat handoff and finite lifted interior`, () => {
      const grid = createPageGrid();
      let lifted = 0,
        backside = 0;
      for (let i = 0; i < grid.uv.length; i += 2) {
        const u = grid.uv[i],
          v = grid.uv[i + 1];
        const flat = deformPageVertex(u, v, {
          ...base,
          direction,
          progress: direction === "back" ? 0 : 1,
        });
        assert.deepEqual(flat.position, [u * base.width, v * base.height, 0]);
        assert.deepEqual(flat.normal, [0, 0, 1]);
        for (const progress of [0, 0.01, 0.2, 0.5, 0.8, 0.99, 1]) {
          const vertex = deformPageVertex(u, v, {
            ...base,
            direction,
            progress,
          });
          assert.ok(
            [...vertex.position, ...vertex.normal].every(Number.isFinite),
          );
          assert.ok(vertex.position[2] >= 0);
          near(Math.hypot(...vertex.normal), 1);
          if (progress === 0.5 && vertex.position[2] > 0) lifted++;
          if (progress === 0.5 && vertex.normal[2] < 0) backside++;
        }
      }
      assert.ok(
        lifted > 100 && backside > 100,
        "A curved flap exposes the paper back",
      );
    });
  }
  test("forward is reverse peel, and tab-up mirrors the leading corner", () => {
    for (const progress of [0.05, 0.2, 0.45, 0.7, 0.9])
      for (const u of [0, 0.2, 0.5, 0.8, 1])
        for (const v of [0, 0.3, 0.7, 1]) {
          const forward = deformPageVertex(u, v, {
            ...base,
            direction: "forward",
            progress,
          });
          const back = deformPageVertex(u, v, {
            ...base,
            direction: "back",
            progress: 1 - progress,
          });
          forward.position.forEach((value, i) => near(value, back.position[i]));
          assert.deepEqual(
            forward,
            deformPageVertex(u, v, {
              ...base,
              direction: "tab-down",
              progress,
            }),
          );
          const up = deformPageVertex(u, 1 - v, {
            ...base,
            direction: "tab-up",
            progress,
          });
          near(up.position[0], forward.position[0]);
          near(up.position[1], base.height - forward.position[1]);
          near(up.position[2], forward.position[2]);
        }
    const down = { ...base, direction: "tab-down" as const, progress: 0.82 };
    assert.ok(
      deformPageVertex(1, 1, down).position[2] >
        deformPageVertex(1, 0, down).position[2],
    );
  });
  test("curl preserves the metric across the arc and straight continuation", () => {
    const delta = 0.001;
    for (const direction of directions)
      for (const progress of [0.2, 0.5, 0.8])
        for (const [u, v] of [
          [0.2, 0.2],
          [0.5, 0.5],
          [0.8, 0.7],
        ]) {
          const params: CurlParameters = { ...base, direction, progress };
          const center = deformPageVertex(u, v, params);
          const dx = subtract(
            deformPageVertex(u + delta / base.width, v, params).position,
            center.position,
          ).map((n) => n / delta) as unknown as Vec3;
          const dy = subtract(
            deformPageVertex(u, v + delta / base.height, params).position,
            center.position,
          ).map((n) => n / delta) as unknown as Vec3;
          near(Math.hypot(...dx), 1, 1e-5);
          near(Math.hypot(...dy), 1, 1e-5);
          near(dot(dx, dy), 0, 1e-5);
          near(dot(dx, center.normal), 0, 1e-5);
          near(dot(dy, center.normal), 0, 1e-5);
        }
  });
  test("crease and half-cylinder continuation are smooth", () => {
    const params: CurlParameters = {
      ...base,
      direction: "back",
      progress: 0.4,
    };
    const c = curlSettings(params),
      q = 0;
    for (const along of [c.crease, c.crease + Math.PI * c.radius]) {
      const position = (distance: number) =>
        deformPageVertex(
          (distance * c.cos - q * c.sin) / base.width,
          (distance * c.sin + q * c.cos + base.height / 2) / base.height,
          params,
        ).position;
      assert.ok(
        Math.hypot(
          ...subtract(position(along + 1e-4), position(along - 1e-4)),
        ) < 0.000201,
      );
    }
  });
  test("completed peel leaves the clipped frame", () => {
    for (const [width, height] of [
      [968, 688],
      [640, 468],
      [400, 900],
    ]) {
      const grid = createPageGrid();
      for (let i = 0; i < grid.uv.length; i += 2) {
        const p = deformPageVertex(grid.uv[i], grid.uv[i + 1], {
          width,
          height,
          direction: "back",
          progress: 1,
        }).position;
        assert.ok(
          p[0] < 0 || p[1] < 0 || p[1] > height,
          `Remaining paper at ${p}`,
        );
      }
    }
  });
});

describe("motion and platform fallback", () => {
  test("damped ease is monotonic with exact endpoints and no overshoot", () => {
    assert.equal(pageTurnEase(0), 0);
    assert.equal(pageTurnEase(1), 1);
    let previous = 0;
    for (let i = 0; i <= 1000; i++) {
      const value = pageTurnEase(i / 1000);
      assert.ok(value >= previous && value <= 1);
      previous = value;
    }
    assert.equal(pageTurnEase(-1), 0);
    assert.equal(pageTurnEase(Infinity), 0);
    assert.equal(pageTurnEase(2), 1);
  });
  test("reduced motion always bypasses canvas, and unavailable GL crossfades", () => {
    assert.equal(chooseTurnMode(true, true), "skip");
    assert.equal(chooseTurnMode(true, false), "skip");
    assert.equal(chooseTurnMode(false, false), "crossfade");
    assert.equal(chooseTurnMode(false, true), "webgl");
  });
  test("null or throwing context creation does not escape into navigation", () => {
    const options = {} as RendererOptions;
    assert.equal(
      createPageTurnRenderer(
        { getContext: () => null } as unknown as HTMLCanvasElement,
        options,
      ),
      null,
    );
    assert.equal(
      createPageTurnRenderer(
        {
          getContext: () => {
            throw new Error("GPU disabled");
          },
        } as unknown as HTMLCanvasElement,
        options,
      ),
      null,
    );
  });
  test("shader failure releases its partial program, shader and context", () => {
    const released: string[] = [];
    const gl = {
      VERTEX_SHADER: 1,
      FRAGMENT_SHADER: 2,
      COMPILE_STATUS: 3,
      createProgram: () => ({}),
      createShader: () => ({}),
      shaderSource: () => {},
      compileShader: () => {},
      getShaderParameter: () => false,
      deleteShader: () => released.push("shader"),
      deleteProgram: () => released.push("program"),
      getExtension: () => ({ loseContext: () => released.push("context") }),
    };
    const canvas = { getContext: () => gl } as unknown as HTMLCanvasElement;
    assert.equal(createPageTurnRenderer(canvas, {} as RendererOptions), null);
    assert.deepEqual(released.sort(), ["context", "program", "shader"]);
  });
  test("WebGL1 is attempted after WebGL2 is unavailable", () => {
    const requested: string[] = [];
    createPageTurnRenderer(
      {
        getContext: (name: string) => {
          requested.push(name);
          return null;
        },
      } as unknown as HTMLCanvasElement,
      {} as RendererOptions,
    );
    assert.deepEqual(requested, ["webgl2", "webgl"]);
  });
});
