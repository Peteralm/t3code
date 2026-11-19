import * as NodeServices from "@effect/platform-node/NodeServices";
import { ClaudeSettings } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { claudeCliVersionOrProbe, probeClaudeCliVersion } from "./ClaudeProvider.ts";

const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);

it.effect("asks the binary for its version only when the provider snapshot has none", () =>
  Effect.gen(function* () {
    let probes = 0;
    const probe = Effect.sync(() => {
      probes += 1;
      return "2.1.325";
    });
    assert.equal(yield* claudeCliVersionOrProbe(Effect.succeed("2.1.300"), probe), "2.1.300");
    assert.equal(probes, 0);
    assert.equal(yield* claudeCliVersionOrProbe(Effect.succeed(null), probe), "2.1.325");
    assert.equal(probes, 1);
    // A binary that cannot answer leaves the version unknown, which the callers treat as too old.
    assert.isNull(yield* claudeCliVersionOrProbe(Effect.succeed(null), Effect.succeed(null)));
  }),
);

it.effect("reads the version a binary prints, and answers null for one that cannot run", () =>
  Effect.gen(function* () {
    // `node --version` prints "v<semver>", the same shape as `claude --version` for this probe.
    const runnable = yield* decodeClaudeSettings({ binaryPath: process.execPath });
    assert.match((yield* probeClaudeCliVersion(runnable)) ?? "", /^\d+\.\d+\.\d+/);

    const missing = yield* decodeClaudeSettings({
      binaryPath: "/nonexistent/t3-missing-claude-binary",
    });
    assert.isNull(yield* probeClaudeCliVersion(missing));
  }).pipe(Effect.provide(NodeServices.layer)),
);
