import { DurableObject } from 'cloudflare:workers';
import { createModels } from '@earendil-works/pi-ai/models';
import { createRegistry, Harness } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';
import { PiHarness } from 'agents/harness/pi';
import { Lifecycle } from 'agents/lifecycle';
import { createAI } from 'agents/models/pi-ai';
import { createSandboxCommandTool } from './sandbox-tool.js';

/**
 * App-scoped Pi worker. Do not publish until a trusted sandbox binding exists
 * and this class has been integrated with the authenticated control plane.
 * The platform must address it exclusively by the server-authorised app ID.
 */
export class KitchenPiHarness extends DurableObject<Env> {
  private appId = '';
  private registry = createRegistry();
  private ai = createAI({ binding: this.env.AI });

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.appId = (await ctx.storage.get<string>('kitchenAppId')) ?? '';
    });
    this.registry.install({ name: 'sandbox', tools: [createSandboxCommandTool({
      // Stable binding: the model cannot choose a different workspace.
      projectId: 'bound-app', schema: obj({ command: str() }),
      provider: { executeShellCommand: async (_ignored, command) => {
        if (!this.appId || !this.env.PI_SANDBOX) throw new Error('Sandbox is not configured.');
        return this.env.PI_SANDBOX.getByName(`app:${this.appId}`).execute(command);
      } }
    })] });
  }

  private harness = new PiHarness({
    harness: ({ storage, context, onWake }) => {
      const models = createModels();
      models.setProvider(this.ai.provider);
      return Harness.open(storage, { models, registry: this.registry, onWake }, context);
    },
    defaults: { model: this.ai(this.env.PI_MODEL || '@cf/meta/llama-3.3-70b-instruct-fp8-fast') }
  });
  lifecycle = Lifecycle.install(this).use(this.harness);

  async submit(prompt: string, operationId: string, appId: string) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(appId)) throw new Error('Invalid app.');
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 16000 || !/^[a-zA-Z0-9_-]{1,128}$/.test(operationId)) throw new Error('Invalid request.');
    if (!this.env.PI_SANDBOX) throw new Error('Sandbox is not configured.');
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(prompt));
    const hash = Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
    await this.ctx.blockConcurrencyWhile(async () => {
      const stored = await this.ctx.storage.get<string>('kitchenAppId');
      if (stored && stored !== appId) throw new Error('App identity mismatch.');
      if (!stored) await this.ctx.storage.put('kitchenAppId', appId);
      const key = `pi-request-${operationId}`;
      const previous = await this.ctx.storage.get<string>(key);
      if (previous && previous !== hash) throw new Error('Operation ID is already bound to a different prompt.');
      if (!previous) await this.ctx.storage.put(key, hash);
      this.appId = appId;
    });
    const receipt = await this.harness.submit(prompt, { operationId });
    const result = await this.harness.wait(receipt.operationId);
    return { accepted: receipt.accepted, status: result.status, text: result.text };
  }

  /** These methods must only be called through an app-authorised route. */
  async messages(appId: string) {
    await this.assertApp(appId);
    return this.harness.messages();
  }

  async abort(operationId: string, appId: string) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(operationId)) throw new Error('Invalid operation ID.');
    await this.assertApp(appId);
    return this.harness.abort({ operationId });
  }

  private async assertApp(appId: string) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(appId)) throw new Error('Invalid app.');
    const stored = await this.ctx.storage.get<string>('kitchenAppId');
    if (!stored || stored !== appId.toLowerCase()) throw new Error('App identity mismatch.');
  }
}
