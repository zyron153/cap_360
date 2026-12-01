-- AlterTable
ALTER TABLE "clinical_notes" ADD COLUMN     "diagnoses" TEXT;

-- CreateTable
CREATE TABLE "icd_codes" (
    "code" VARCHAR(12) NOT NULL,
    "title" TEXT NOT NULL,
    "titleEn" TEXT NOT NULL,
    "chapter" VARCHAR(2) NOT NULL,
    "uri" TEXT NOT NULL,
    "isResidual" BOOLEAN NOT NULL,
    "searchText" TEXT NOT NULL,
    "release" VARCHAR(10) NOT NULL,

    CONSTRAINT "icd_codes_pkey" PRIMARY KEY ("code")
);

-- CreateIndex
CREATE INDEX "icd_codes_chapter_idx" ON "icd_codes"("chapter");

