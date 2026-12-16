-- CreateTable
CREATE TABLE "SpotifyLinkCache" (
    "spotifyUrl" TEXT NOT NULL PRIMARY KEY,
    "youtubeUrl" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "artist" TEXT NOT NULL,
    "length" REAL NOT NULL,
    "thumbnailUrl" TEXT,
    "isLive" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "KeywordLinkCache" (
    "keyword" TEXT NOT NULL PRIMARY KEY,
    "youtubeUrl" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "artist" TEXT NOT NULL,
    "length" REAL NOT NULL,
    "thumbnailUrl" TEXT,
    "isLive" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateIndex
CREATE INDEX "SpotifyLinkCache_youtubeUrl_idx" ON "SpotifyLinkCache"("youtubeUrl");

-- CreateIndex
CREATE INDEX "KeywordLinkCache_youtubeUrl_idx" ON "KeywordLinkCache"("youtubeUrl");
