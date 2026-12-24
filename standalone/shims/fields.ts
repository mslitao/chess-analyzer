// Standalone stand-in for "@hatch/space-sdk/fields".
//
// In the space build this is a compile-time macro that derives input
// attributes (maxLength, min/max, required) from each action's request
// schema. The standalone build has no macro step, so actionFields returns
// a proxy that yields empty attribute objects for any field path; the
// server still validates every request against the same schemas, so the
// only loss is client-side input hints.
const empty: Record<string, unknown> = {};
const proxy: unknown = new Proxy(empty, {
  get: (_target, prop) => (prop === Symbol.toPrimitive || prop === "then" ? undefined : proxy),
});
// Each action maps to a record of field-attribute objects; the proxy
// answers every path with an empty object to spread into an input.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function actionFields<T>(): { [K in keyof T]: any } {
  return proxy as { [K in keyof T]: any };
}
