// What the server and the panel send each other (types only; the panel has no Node types). Game, LiveServer and the
// other types that modules use too are in sdk.ts

// local: a folder put into data/modules by hand; index, file: installed in the panel
export type ModuleOrigin = "built-in" | "local" | "index" | "file";

export type ModuleInfo = {
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
  origin: ModuleOrigin;
  index?: string; // the index it was installed from
  error?: string; // why it does not run
};

// what is in a .zip file, before it is imported
export type ModuleFile = {
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
  dependencies: Record<string, string>;
  files: { path: string; size: number }[];
  sha256: string; // of the content: the same module always has the same one, however it was packed
  installed?: { version: string; origin: ModuleOrigin };
};

// a module in an index
export type Offer = {
  index: string;
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
  homepage?: string;
  installed?: string; // the installed version
  action: "install" | "update" | "none";
};

export type CertificateSource = "acme" | "custom" | "self-signed";
export type CertificateInfo = { validFrom: number; validTo: number; issuer: string; names: string };

export type AddressInfo = {
  host: string;
  source: CertificateSource;
  status: "active" | "waiting" | "failing" | "expired";
  certificate: CertificateInfo | null;
  renewAt: number | null;
  error: string | null;
  retryAt: number | null;
};
