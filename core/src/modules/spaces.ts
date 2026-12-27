/**
 * Spaces module — the project switcher's backend. Owns Space CRUD, open/close,
 * and visual-layout persistence. A Space is a project; usually one folder that all other
 * apps operate on.
 */
import type { CoreContext } from "../ctx.js";
import type { CoreModule, ModuleFactory } from "./module.js";
import { listLocalDir } from "./localFolders.js";

export const spacesModule: ModuleFactory = (ctx: CoreContext): CoreModule => ({
  name: "spaces",
  handlers: {
    "spaces.list": () => ctx.store.listSpaces(),
    "spaces.storedIds": () => ctx.store.storedSpaceIds(),
    "local.listDir": ({ path }) => listLocalDir(path),
    "spaces.get": ({ id }) => ctx.store.getSpace(id),
    "spaces.create": async (params) => {
      const space = await ctx.store.createSpace(params);
      ctx.bus.emit("space.updated", { space });
      return space;
    },
    "spaces.update": async ({ id, patch }) => {
      const space = await ctx.store.updateSpace(id, patch);
      ctx.bus.emit("space.updated", { space });
      return space;
    },
    "spaces.delete": async ({ id }) => {
      await ctx.store.deleteSpace(id);
      ctx.bus.emit("space.removed", { id });
    },
    "spaces.reorder": async ({ order }) => {
      // Another window of the app reloads its list on this.
      for (const space of await ctx.store.reorderSpaces(order)) ctx.bus.emit("space.updated", { space });
      return true;
    },
    "spaces.open": async ({ id }) => {
      // Opening a Space is where watchers would attach; modules listen lazily per request
      // for now. Kept explicit so the lifecycle hook exists.
      await ctx.requireSpace(id);
    },
    "spaces.close": async ({ id }) => {
      await ctx.requireSpace(id);
    },
    "spaces.saveLayout": async ({ id, name, tree }) => {
      await ctx.store.saveLayout(id, name, tree);
      const space = await ctx.store.getSpace(id);
      if (space) ctx.bus.emit("space.updated", { space });
    },
  },
});

export const profilesModule: ModuleFactory = (ctx: CoreContext): CoreModule => ({
  name: "profiles",
  handlers: {
    "profiles.list": () => ctx.store.listProfiles(),
    "profiles.create": ({ name }) => ctx.store.createProfile(name),
    "profiles.delete": ({ id }) => ctx.store.deleteProfile(id),
  },
});
