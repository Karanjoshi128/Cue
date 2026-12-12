import { AsyncLocalStorage } from "node:async_hooks";

export const mobileAdminPrincipal = new AsyncLocalStorage<{ email: string; verifiedAt: Date }>();
