// The sign-in landing page has no standalone module in the default policy.
// If governance supplies a welcome policy, the route guard must still apply it.
export function isDashboardLanding(subpath: string, modules: object) {
  return /^welcome\/?$/.test(subpath) && !Object.hasOwn(modules, "welcome");
}
