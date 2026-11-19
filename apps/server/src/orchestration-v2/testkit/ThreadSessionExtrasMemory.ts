import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ThreadSessionExtras from "../ThreadSessionExtras.ts";

/** A secret store kept in a map, for tests that do not exercise the on-disk store. */
const makeMemorySecretStore = (entries: Map<string, Uint8Array> = new Map()) =>
  ServerSecretStore.ServerSecretStore.of({
    get: (name) => Effect.sync(() => Option.fromNullishOr(entries.get(name))),
    set: (name, value) => Effect.sync(() => void entries.set(name, value)),
    create: (name, value) => Effect.sync(() => void entries.set(name, value)),
    getOrCreateRandom: (name, bytes) =>
      Effect.sync(() => {
        const existing = entries.get(name);
        if (existing !== undefined) return existing;
        const created = new Uint8Array(bytes);
        entries.set(name, created);
        return created;
      }),
    remove: (name) => Effect.sync(() => void entries.delete(name)),
  });

export const layerMemorySecretStore = Layer.sync(ServerSecretStore.ServerSecretStore, () =>
  makeMemorySecretStore(),
);

/** The real session-extras store over a fresh in-memory secret store. */
export const layer = ThreadSessionExtras.layer.pipe(Layer.provide(layerMemorySecretStore));
