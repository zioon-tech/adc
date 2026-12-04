export function registrationSourceResolver(options: {
  origin: string;
  clients?: { id: string; redirectUris: string[]; scopes: string[]; registrationSource?: string }[];
  directSource?: string;
}): (callback: unknown) => string;
