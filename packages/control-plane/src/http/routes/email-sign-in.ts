// The login page's request for a sign-in link (email-link-sign-in.md §3): anonymous, and it never says whether an address has an account.
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { ZodTypeProvider } from '../plugins/zod.js'
import type { HttpDeps } from '../deps.js'
import { Tag } from '../plugins/openapi.js'
import { ErrorDto } from '../dto/index.js'
import { clientAddress } from '../client-address.js'

const Body = z.strictObject({
  email: z.string().min(3).max(320),
  // Required where the deployment set a Turnstile site.
  captchaToken: z.string().min(1).max(4096).optional(),
  // The language of the message; the console sends the one it is shown in.
  locale: z.enum(['en', 'zh-CN']).default('en'),
  // A random id the asking browser keeps; the link carries it back, and only that browser goes on without a click.
  askId: z.uuid().optional()
})

/** `connector` set ⇒ no link was sent: the address's domain signs in through that connector. */
const ResultDto = z.object({
  sent: z.boolean(),
  connector: z.object({ connectorId: z.string() }).nullable()
})

const REFUSALS = {
  invalid: { code: 'EMAIL_INVALID', message: 'not an email address this sign-in accepts' },
  subaddress: { code: 'EMAIL_SUBADDRESS', message: 'an address with "+" cannot sign in by email' },
  domain: { code: 'EMAIL_DOMAIN_NOT_ALLOWED', message: 'this email domain cannot sign in by email' },
  captcha: { code: 'CAPTCHA_FAILED', message: 'the captcha check did not pass' }
} as const

export function emailSignInRoutes(deps: HttpDeps) {
  return async function emailSignInRoutesPlugin(app: FastifyInstance): Promise<void> {
    const service = deps.emailSignIn
    if (!service) return
    const r = app.withTypeProvider<ZodTypeProvider>()

    r.post(
      '/sign-in/email-link',
      {
        schema: {
          tags: [Tag.Deployment],
          summary: 'Send a sign-in link to an address',
          description:
            'Anonymous. Sends a single-use sign-in link to an address on one of the mailbox domains the deployment allows or, where the deployment admits hosted business mail, on a domain whose mail such a service receives; opening it signs the address in, creating its account on first use. The answer never depends on whether the address has an account. `connector` is set, and nothing is sent, when the address’s domain signs in through an organization’s single sign-on connection. 422 carries `code`: `EMAIL_INVALID`, `EMAIL_SUBADDRESS`, `EMAIL_DOMAIN_NOT_ALLOWED` or `CAPTCHA_FAILED`. 429 carries `retry-after`. 503 means nothing was sent: the captcha, the domain’s mail records, the identity service or the mail provider could not be reached.',
          operationId: 'sendSignInLink',
          body: Body,
          response: { 200: ResultDto, 400: ErrorDto, 422: ErrorDto, 429: ErrorDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        void reply.header('cache-control', 'no-store')
        const result = await service.request({
          email: req.body.email,
          ...(req.body.captchaToken ? { captchaToken: req.body.captchaToken } : {}),
          clientAddress: clientAddress(req, deps.config.TRUSTED_PROXY_HOPS ?? 0),
          locale: req.body.locale,
          ...(req.body.askId ? { askId: req.body.askId } : {})
        })
        switch (result.kind) {
          case 'sent':
            return { sent: true, connector: null }
          case 'sso':
            return { sent: false, connector: { connectorId: result.connectorId } }
          case 'refused':
            return reply.code(422).send({ error: 'Unprocessable Entity', statusCode: 422, ...REFUSALS[result.reason] })
          case 'limited':
            void reply.header('retry-after', String(result.retryAfterSec))
            return reply.code(429).send({
              error: 'Too Many Requests',
              statusCode: 429,
              message: 'too many sign-in links; try again later'
            })
          case 'unavailable':
            return reply
              .code(503)
              .send({ error: 'Service Unavailable', statusCode: 503, message: 'temporarily unavailable' })
        }
      }
    )
  }
}
