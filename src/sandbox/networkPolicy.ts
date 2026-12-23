import { z } from "zod";

/** Forme attendue de `sbx policy ls <sandbox> --json` : tout écart arrête la fabrication. */
const PolicySchema = z.object({
  rules: z.array(
    z.object({
      resource_type: z.string(),
      decision: z.enum(["allow", "deny"]),
      resources: z.array(z.string()),
    }),
  ),
});

/** « hôte:port » ou motif ; un port absent vaut tous les ports. */
function parse(resource: string): { host: string; port: string | undefined } {
  const [host = "", port] = resource.toLowerCase().split(":");
  return { host, port };
}

/** « *.exemple.com » couvre « api.exemple.com » (un seul niveau), « ** » couvre tout. */
function hostCovers(pattern: string, host: string): boolean {
  if (!pattern.includes("*")) return pattern === host;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  // Un « * » simple ne couvre pas un « ** », qui est plus large que lui.
  const regex = escaped.replace(/\*\*/g, "\u0000").replace(/\*/g, "(?:(?!\\*\\*)[^.])+").replace(/\u0000/g, ".*");
  return new RegExp(`^${regex}$`).test(host);
}

/** Tout ce qu'ouvre `resource` est-il compris dans ce qu'ouvre `pattern` ? */
function covers(pattern: string, resource: string): boolean {
  const a = parse(pattern);
  const b = parse(resource);
  return (!a.port || a.port === b.port) && hostCovers(a.host, b.host);
}

/** Les deux entrées ont-elles au moins une destination en commun ? */
function overlaps(a: string, b: string): boolean {
  const x = parse(a);
  const y = parse(b);
  return (!x.port || !y.port || x.port === y.port) && (hostCovers(x.host, y.host) || hostCovers(y.host, x.host));
}

/**
 * Compare les autorisations en vigueur aux destinations de la configuration et
 * rend celles qu'il faut refuser. Une autorisation plus large qu'une destination
 * utile ne peut être ni gardée (elle ouvre autre chose) ni refusée (un refus
 * l'emporte : la destination utile serait coupée) : on s'arrête.
 */
export function resourcesToDeny(policyJson: string, allowedHosts: string[]): string[] {
  let data: unknown;
  try {
    data = JSON.parse(policyJson);
  } catch {
    data = undefined;
  }
  const policy = PolicySchema.safeParse(data);
  if (!policy.success) throw new Error("Politique réseau de la sandbox illisible : la fabrication ne continue pas sans pouvoir la restreindre.");
  const granted = policy.data.rules.filter((r) => r.resource_type === "network" && r.decision === "allow").flatMap((r) => r.resources);

  // Les destinations viennent d'être autorisées : si elles manquent, on lit mal la politique.
  const missing = allowedHosts.filter((host) => !granted.some((resource) => covers(resource, host)));
  if (missing.length > 0)
    throw new Error(`La politique réseau de la sandbox ne mentionne pas ${missing.join(", ")}, pourtant autorisé à l'instant : la fabrication ne continue pas sans pouvoir la restreindre.`);

  const outside = [...new Set(granted)].filter((resource) => !allowedHosts.some((host) => covers(host, resource)));
  const tooBroad = outside.filter((resource) => allowedHosts.some((host) => overlaps(resource, host)));
  if (tooBroad.length > 0)
    throw new Error(
      `Une autorisation réseau de sbx est plus large que la configuration : ${tooBroad.join(", ")}. ` +
        "Un adulte doit la retirer (« sbx policy ls --wide », puis « sbx policy rm network »), " +
        "ou l'ajouter à sandbox.extraAllowedHosts pour l'accepter.",
    );
  return outside;
}
