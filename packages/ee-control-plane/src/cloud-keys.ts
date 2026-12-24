// Only the Cloud build pins a key set. No runtime configuration can opt a distribution into trusting a signer.
export const cloudPublicKeys: Readonly<Record<string, string>> = {}
