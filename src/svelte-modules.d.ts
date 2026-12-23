// Types `.svelte` imports for `vp check`, which can't read the components themselves.
// This is a copy of Svelte's own declaration. With TypeScript 7, svelte-check removes that
// one from node_modules, and every later `vp check` would fail. svelte-check does read the
// components, so tsconfig.svelte.json leaves this file out.
declare module "*.svelte" {
  import type { SvelteComponent } from "svelte";
  import type { LegacyComponentType } from "svelte/legacy";
  const Comp: LegacyComponentType;
  type Comp = SvelteComponent;
  export default Comp;
}
