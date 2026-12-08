export function isManagedWorkspace(route: Pick<Location, "pathname" | "search">): boolean {
  return route.pathname === "/" && (route.search === "?tasks=1" || route.search === "?tasks=1&doc=2");
}
