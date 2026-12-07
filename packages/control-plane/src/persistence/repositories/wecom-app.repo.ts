// An organization's WeCom app credential (wecom-integration.md §6): one row per organization, the secret sealed under its key.
import type { PrismaLike } from '../prisma.js'
import type { SecretCipher } from '../../secrets/cipher.js'
import { orgScope } from '../../secrets/scope.js'
import type { OrgId } from '../../domain/ids.js'

export interface WeComOrgAppCredential {
  corpId: string
  secret: string
}

export interface WeComOrgAppStore {
  /** The stored credential with its secret opened; null when the organization set none. */
  get(orgId: OrgId): Promise<WeComOrgAppCredential | null>
  set(orgId: OrgId, app: WeComOrgAppCredential, updatedBy: string | null): Promise<void>
  /** True when a credential was removed. */
  clear(orgId: OrgId): Promise<boolean>
}

export class PgWeComOrgAppStore implements WeComOrgAppStore {
  constructor(
    private readonly db: PrismaLike,
    private readonly cipher: SecretCipher
  ) {}

  async get(orgId: OrgId): Promise<WeComOrgAppCredential | null> {
    const row = await this.db.weComOrgApp.findUnique({ where: { orgId } })
    if (!row) return null
    return { corpId: row.corpId, secret: await this.cipher.open(row.secret, orgScope(orgId)) }
  }

  async set(orgId: OrgId, app: WeComOrgAppCredential, updatedBy: string | null): Promise<void> {
    const secret = await this.cipher.seal(app.secret, orgScope(orgId))
    await this.db.weComOrgApp.upsert({
      where: { orgId },
      create: { orgId, corpId: app.corpId, secret, updatedBy },
      update: { corpId: app.corpId, secret, updatedBy }
    })
  }

  async clear(orgId: OrgId): Promise<boolean> {
    return (await this.db.weComOrgApp.deleteMany({ where: { orgId } })).count > 0
  }
}
