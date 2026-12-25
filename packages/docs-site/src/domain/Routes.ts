import * as Route from "effect/ui/Route"

export const AppRoute = Route.union({
  Home: Route.make("/"),
  TestRunner: Route.make("/test-runner"),
  Troubleshooting: Route.make("/troubleshooting"),
  Playground: Route.make("/playground"),
  Reference: Route.make("/reference"),
  Module: Route.make("/modules/*"),
  NotFound: Route.make("/*")
})

export type AppRoute = typeof AppRoute.Type

export const moduleHref = (slug: string, hash?: string | null): string => {
  const base = AppRoute.Module.href({ params: { "*": slug } })
  return hash ? `${base}#${hash}` : base
}

export const homeHref = (hash?: string | null): string => {
  const base = AppRoute.Home.href()
  return hash ? `${base}#${hash}` : base
}

export const testRunnerHref = (hash?: string | null): string => {
  const base = AppRoute.TestRunner.href()
  return hash ? `${base}#${hash}` : base
}

export const troubleshootingHref = (hash?: string | null): string => {
  const base = AppRoute.Troubleshooting.href()
  return hash ? `${base}#${hash}` : base
}

export const playgroundHref = (hash?: string | null): string => {
  const base = AppRoute.Playground.href()
  return hash ? `${base}#${hash}` : base
}

export const referenceHref = (hash?: string | null): string => {
  const base = AppRoute.Reference.href()
  return hash ? `${base}#${hash}` : base
}

export const resolveSiteHref = (path: string, hash?: string | null): string => {
  const hashIdx = path.indexOf("#")
  const rawPath = hashIdx === -1 ? path : path.slice(0, hashIdx)
  const resolvedHash = hash ?? (hashIdx === -1 ? null : path.slice(hashIdx + 1) || null)
  if (rawPath === "/") return homeHref(resolvedHash)
  if (rawPath === "/test-runner") return testRunnerHref(resolvedHash)
  if (rawPath === "/troubleshooting") return troubleshootingHref(resolvedHash)
  if (rawPath === "/playground") return playgroundHref(resolvedHash)
  if (rawPath === "/reference") return referenceHref(resolvedHash)
  if (rawPath.startsWith("/modules/")) return moduleHref(rawPath.slice("/modules/".length), resolvedHash)
  return resolvedHash ? `${rawPath}#${resolvedHash}` : rawPath
}
