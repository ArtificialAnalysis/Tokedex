/** For each request field, the values that ask for what leaving the field out gives. */
export type InertFields = Readonly<Record<string, readonly unknown[]>>;

/** The body without the fields that ask for nothing, so no provider refuses or reports them. */
export function withoutInertFields(body: Readonly<Record<string, unknown>>, inert: InertFields): Record<string, unknown> {
  return Object.fromEntries(Object.entries(body).filter(([name, value]) => !Object.hasOwn(inert, name)
    || !inert[name]!.some((idle) => JSON.stringify(idle) === JSON.stringify(value))));
}
