declare module "oidc-provider" {
  import type { IncomingMessage, ServerResponse } from "node:http";

  export interface InteractionDetails {
    params: { client_id: string };
    prompt?: {
      name?: string;
      details?: {
        missingOIDCScope?: string[];
        missingOIDCClaims?: string[];
        missingResourceScopes?: { [resource: string]: string[] };
      };
    };
    grantId?: string;
    session: { accountId: string };
  }

  export interface ClientModel {
    clientName?: string;
  }

  export interface GrantModel {
    addOIDCScope(scope: string): void;
    addOIDCClaims(claims: string[]): void;
    addResourceScope(resource: string, scope: string): void;
    save(): Promise<string>;
  }

  export interface ProviderInstance {
    callback(): (req: IncomingMessage, res: ServerResponse) => Promise<void>;
    interactionDetails(req: IncomingMessage, res: ServerResponse): Promise<InteractionDetails>;
    interactionFinished(req: IncomingMessage, res: ServerResponse, result: object, options?: { mergeWithLastSubmission?: boolean }): Promise<void>;
    Client: { find(clientId: string): Promise<ClientModel | undefined> };
    Grant: {
      new(input: { accountId: string; clientId: string }): GrantModel;
      find(grantId: string): Promise<GrantModel | undefined>;
    };
  }

  const Provider: new (issuer: string, configuration: object) => ProviderInstance;
  export default Provider;
}
