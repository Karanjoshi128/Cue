BEGIN;

ALTER TABLE "Subscription" ADD COLUMN IF NOT EXISTS "purchaseNotifiedAt" TIMESTAMP(3);

CREATE TABLE IF NOT EXISTS "MobileSession" (
    "id" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "deviceName" TEXT NOT NULL,
    "userAgent" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "verifiedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "MobileSession_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "AdminDevice" (
    "id" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "deviceName" TEXT NOT NULL,
    "notifySubscriptions" BOOLEAN NOT NULL DEFAULT true,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "AdminDevice_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "AdminDevice_sessionId_fkey" FOREIGN KEY ("sessionId")
        REFERENCES "MobileSession"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "MobileSession_tokenHash_key" ON "MobileSession"("tokenHash");
CREATE INDEX IF NOT EXISTS "MobileSession_email_expiresAt_idx" ON "MobileSession"("email", "expiresAt");
CREATE UNIQUE INDEX IF NOT EXISTS "AdminDevice_token_key" ON "AdminDevice"("token");
CREATE INDEX IF NOT EXISTS "AdminDevice_sessionId_idx" ON "AdminDevice"("sessionId");

ALTER TABLE "MobileSession" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AdminDevice" ENABLE ROW LEVEL SECURITY;

COMMIT;
