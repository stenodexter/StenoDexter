// Local seed: wipes the database and fills it with tests, users and attempts
// to click around with. Files go to the bucket in .env (local S3, see
// docker-compose.dev.yml).
//
//   pnpm exec tsx --env-file=.env scripts/dev/seed.ts
//
// NEVER run against production: it TRUNCATES every table.

import {
  CreateBucketCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { sql } from "drizzle-orm";
import { jsPDF } from "jspdf";
import { nanoid } from "nanoid";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createMp3Encoder } from "wasm-media-encoders";

import { env } from "~/env";
import { db } from "~/server/db";
import {
  admin,
  account,
  notifications,
  payment,
  subscription,
  testAttempts,
  tests,
  testSpeeds,
  typingAttempts,
  typingTests,
  user,
} from "~/server/db/schema";
import { hashPassword } from "~/server/lib/hash";
import { attemptService } from "~/server/api/routers/attempt/attempt.service";
import { typingAttemptService } from "~/server/api/routers/typing-tests/attempt/typing-attempt.service";
import type { AuthUser } from "~/server/better-auth/config";
import { GENERAL, LEGAL, SPECIAL, TYPING } from "./passages";

if (!env.DATABASE_URL.includes("localhost") || !env.R2_ENDPOINT) {
  throw new Error("Refusing to seed: DATABASE_URL / R2_ENDPOINT are not local");
}

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(Date.now() - ms);

// ── files ─────────────────────────────────────────────────────────────────────

const s3 = new S3Client({
  region: "auto",
  endpoint: env.R2_ENDPOINT,
  forcePathStyle: true,
  credentials: {
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
  },
});

async function upload(key: string, body: Uint8Array, contentType: string) {
  await s3.send(
    new PutObjectCommand({
      Bucket: env.R2_BUCKET,
      Key: key,
      Body: body,
      ContentType: contentType,
    }),
  );
  return key;
}

const RATE = 22050;

/** A soft tick per word at `wpm`, so the length matches a real dictation. */
async function dictationMp3(words: number, wpm: number) {
  const seconds = Math.ceil((words / wpm) * 60);
  const pcm = new Float32Array(seconds * RATE);
  const gap = (60 / wpm) * RATE;
  for (let w = 0; w < words; w++) {
    const start = Math.floor(w * gap);
    for (let i = 0; i < RATE * 0.12 && start + i < pcm.length; i++) {
      const fade = 1 - i / (RATE * 0.12);
      pcm[start + i] = 0.25 * fade * Math.sin((2 * Math.PI * 520 * i) / RATE);
    }
  }
  const enc = await createMp3Encoder();
  enc.configure({ sampleRate: RATE, channels: 1, bitrate: 64 });
  const a = enc.encode([pcm]).slice();
  const b = enc.finalize().slice();
  const mp3 = new Uint8Array(a.length + b.length);
  mp3.set(a);
  mp3.set(b, a.length);
  return { mp3, seconds };
}

function pdf(title: string, body: string) {
  const doc = new jsPDF();
  doc.setFontSize(16);
  doc.text(title, 15, 20);
  doc.setFontSize(12);
  doc.text(doc.splitTextToSize(body, 180) as string[], 15, 32);
  return new Uint8Array(doc.output("arraybuffer"));
}

const words = (t: string) => t.trim().split(/\s+/).length;

/** Mangles a passage a little, like a real transcription. */
function withMistakes(text: string, edits: [string, string][]) {
  return edits.reduce((t, [from, to]) => t.replace(from, to), text);
}

// ── seed ──────────────────────────────────────────────────────────────────────

async function main() {
  await s3
    .send(new CreateBucketCommand({ Bucket: env.R2_BUCKET }))
    .catch((err: { name?: string }) => {
      if (!/BucketAlready/.test(err.name ?? "")) throw err;
    });

  console.log("Wiping tables…");
  await db.execute(sql`
    TRUNCATE "typing_leaderboard", "typing_results", "typing_attempts", "typing_tests",
             "leaderboard", "results", "test_attempts", "test_speeds", "tests",
             "notifications", "hall_of_fame", "subscription", "payment_proof",
             "device", "session", "account", "verification", "user",
             "admin_invite_usage", "admin_invite", "admin_session", "admin"
    CASCADE`);

  // ── admins ──
  await db.insert(admin).values([
    {
      id: "system",
      name: "System",
      username: "system",
      passwordHash: await hashPassword(nanoid(24)),
      isSystem: true,
      isSuper: true,
    },
    {
      id: nanoid(),
      name: "Local Admin",
      username: "admin",
      passwordHash: await hashPassword("admin123"),
      isSuper: true,
    },
  ]);

  // ── users ──
  const mkUser = async (o: {
    name: string;
    email: string;
    password: string;
    demo?: { expiresAt: Date; note: string };
  }) => {
    const id = nanoid();
    await db.insert(user).values({
      id,
      name: o.name,
      email: o.email,
      emailVerified: true,
      isDemo: !!o.demo,
      demoExpiresAt: o.demo?.expiresAt,
      demoNote: o.demo?.note,
      demoCreatedByAdminId: o.demo ? "system" : undefined,
    });
    await db.insert(account).values({
      id: nanoid(),
      accountId: id,
      providerId: "credential",
      userId: id,
      password: await hashPassword(o.password),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    return { id, isDemo: !!o.demo } as AuthUser;
  };

  const student = await mkUser({
    name: "Aarav Mehta",
    email: "student@local.test",
    password: "student123",
  });
  const student2 = await mkUser({
    name: "Neha Verma",
    email: "student2@local.test",
    password: "student123",
  });
  const unpaid = await mkUser({
    name: "Kabir Singh",
    email: "unpaid@local.test",
    password: "student123",
  });
  const demo = await mkUser({
    name: "Demo Student",
    email: "demo@local.test",
    password: "demo123",
    demo: { expiresAt: new Date(Date.now() + 30 * DAY), note: "Has activity" },
  });
  await mkUser({
    name: "Fresh Demo",
    email: "demo2@local.test",
    password: "demo123",
    demo: { expiresAt: new Date(Date.now() + 7 * DAY), note: "No activity" },
  });

  const periodEnd = new Date(Date.now() + 30 * DAY);
  await db.insert(subscription).values([
    {
      id: nanoid(),
      userId: student.id,
      type: "app",
      currentPeriodEnd: periodEnd,
    },
    {
      id: nanoid(),
      userId: student.id,
      type: "typing",
      currentPeriodEnd: periodEnd,
    },
    {
      id: nanoid(),
      userId: student2.id,
      type: "app",
      currentPeriodEnd: periodEnd,
    },
  ]);

  // A payment waiting for approval (Admissions page).
  const screenshot = await upload(
    "steno-dexter/payments/seed-screenshot.png",
    readFileSync(join(process.cwd(), "public/payment-qr.png")),
    "image/png",
  );
  await db.insert(payment).values({
    userId: unpaid.id,
    amount: 2000,
    screenshotKey: screenshot,
    type: "fresh",
    plan: "full",
    fromUPIId: "kabir@okbank",
  });

  // ── dictation tests ──
  console.log("Generating audio + PDFs…");
  const makeTest = async (o: {
    title: string;
    type: "legal" | "general" | "special";
    text: string;
    status: "draft" | "active";
    createdAt: Date;
    wpms: number[];
    lockedCursor?: boolean;
    withSolution?: boolean;
  }) => {
    const slug = o.title.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const matterPdfKey = await upload(
      `steno-dexter/matters/${slug}.pdf`,
      pdf(o.title, o.text),
      "application/pdf",
    );
    const outlinePdfKey = await upload(
      `steno-dexter/outlines/${slug}.pdf`,
      pdf(
        `${o.title} — Outline`,
        "Shorthand outlines for this passage (placeholder).",
      ),
      "application/pdf",
    );
    const solutionAudioKey = o.withSolution
      ? await upload(
          `steno-dexter/solutions/${slug}.mp3`,
          (await dictationMp3(40, 120)).mp3,
          "audio/mpeg",
        )
      : null;

    const [test] = await db
      .insert(tests)
      .values({
        title: o.title,
        type: o.type,
        matterPdfKey,
        outlinePdfKey,
        correctAnswer: o.text,
        lockedCursor: o.lockedCursor ?? false,
        status: o.status,
        createdAt: o.createdAt,
        solutionAudioKey,
        adminId: "system",
      })
      .returning();

    const speeds = [];
    for (const [i, wpm] of o.wpms.entries()) {
      const { mp3, seconds } = await dictationMp3(words(o.text), wpm);
      const audioKey = await upload(
        `steno-dexter/dictations/${slug}-${wpm}.mp3`,
        mp3,
        "audio/mpeg",
      );
      const [speed] = await db
        .insert(testSpeeds)
        .values({
          testId: test!.id,
          wpm,
          audioKey,
          dictationSeconds: seconds,
          breakSeconds: 30,
          writtenDurationSeconds: 5 * 60,
          sortOrder: i,
        })
        .returning();
      speeds.push(speed!);
    }
    return { test: test!, speeds };
  };

  // Within 24h: first attempt at each speed counts as a test.
  const fresh = await makeTest({
    title: "Legal Dictation — Session 12",
    type: "legal",
    text: LEGAL,
    status: "active",
    createdAt: ago(2 * HOUR),
    wpms: [80, 100],
    withSolution: true,
  });
  // Older than 24h: practice only for new attempts; has a leaderboard.
  const older = await makeTest({
    title: "General Dictation — Session 11",
    type: "general",
    text: GENERAL,
    status: "active",
    createdAt: ago(3 * DAY),
    wpms: [80, 100],
    lockedCursor: true,
    withSolution: true,
  });
  await makeTest({
    title: "Special Dictation — Committee Rules (draft)",
    type: "special",
    text: SPECIAL,
    status: "draft",
    createdAt: ago(1 * HOUR),
    wpms: [80],
  });

  // ── dictation attempts (scored by the real engine) ──
  console.log("Submitting attempts…");
  const dictation = async (
    who: AuthUser,
    t: { test: typeof tests.$inferSelect },
    speed: typeof testSpeeds.$inferSelect,
    type: "assessment" | "practice",
    answer: string,
    tookSeconds: number,
  ) => {
    const [a] = await db
      .insert(testAttempts)
      .values({
        userId: who.id,
        testId: t.test.id,
        speedId: speed.id,
        type,
        stage: "writing",
        stageStartedAt: ago(tookSeconds * 1000),
        writingStartedAt: ago(tookSeconds * 1000),
      })
      .returning();
    await attemptService.submit({ attemptId: a!.id, answerFinal: answer }, who);
  };

  const [older80, older100] = older.speeds;
  const [fresh80] = fresh.speeds;

  await dictation(
    student,
    older,
    older80!,
    "assessment",
    withMistakes(GENERAL, [
      ["backbone", "back bone"],
      ["livelihood", "livlihood"],
      ["drip irrigation", "drip irigation"],
    ]),
    260,
  );
  await dictation(
    student2,
    older,
    older80!,
    "assessment",
    withMistakes(GENERAL, [
      ["several schemes", "many schemes"],
      ["marginal ", ""],
      ["transparent", "transparant"],
      ["timely", "time"],
      ["uncertain weather", "uncertain whether"],
    ]),
    290,
  );
  await dictation(
    student2,
    older,
    older100!,
    "assessment",
    withMistakes(GENERAL, [
      ["population", "populations"],
      ["soil testing", "soil test"],
    ]),
    280,
  );
  await dictation(
    student,
    older,
    older80!,
    "practice",
    withMistakes(GENERAL, [["backbone", "back bone"]]),
    240,
  );
  await dictation(
    student,
    fresh,
    fresh80!,
    "assessment",
    withMistakes(LEGAL, [
      ["impugned", "impunged"],
      ["Per contra", "Percontra"],
    ]),
    270,
  );

  // Demo user's activity — what "Reset activity" should clear.
  await dictation(
    demo,
    fresh,
    fresh80!,
    "assessment",
    withMistakes(LEGAL, [
      ["petitioner submitted", "petitioner submit"],
      ["perused", "perusal"],
      ["remanded", "remainded"],
    ]),
    285,
  );
  await dictation(
    demo,
    older,
    older80!,
    "practice",
    withMistakes(GENERAL, [
      ["Agriculture", "Agricultural"],
      ["credit", "credits"],
    ]),
    250,
  );

  // ── typing tests ──
  const [typing] = await db
    .insert(typingTests)
    .values({
      title: "RTI Act — Typing Passage",
      correctTranscription: TYPING,
      durationSeconds: 5 * 60,
    })
    .returning();
  await db
    .insert(typingTests)
    .values({
      title: "Committee Rules — Typing Passage",
      correctTranscription: SPECIAL,
      durationSeconds: 3 * 60,
    });

  const typingAttempt = async (
    who: AuthUser,
    answer: string,
    tookSeconds: number,
  ) => {
    const [a] = await db
      .insert(typingAttempts)
      .values({
        userId: who.id,
        testId: typing!.id,
        type: "test",
        stage: "writing",
        writingStartedAt: ago(tookSeconds * 1000),
      })
      .returning();
    await typingAttemptService.submit(
      { attemptId: a!.id, answerFinal: answer },
      who.id,
    );
  };
  await typingAttempt(
    student,
    withMistakes(TYPING, [
      ["transparency", "transparancy"],
      ["thirty", "30"],
    ]),
    240,
  );
  await typingAttempt(
    demo,
    withMistakes(TYPING, [
      ["accountability", "accountablity"],
      ["dissemination", "disemination"],
      ["formally", "formerly"],
    ]),
    280,
  );

  // ── notifications ──
  await db.insert(notifications).values([
    {
      id: nanoid(),
      title: "Welcome to StenoDexter",
      message: "New dictations are added every day.",
      to: "everyone",
      seenBy: [demo.id, student.id],
      createdAt: ago(2 * DAY),
    },
    {
      id: nanoid(),
      title: "New test available",
      message: `"${fresh.test.title}" has been published. Attempt now!`,
      to: "everyone",
      link: `/user/tests/${fresh.test.id}`,
      isLinkExternal: false,
      seenBy: [demo.id],
      createdAt: ago(2 * HOUR),
    },
    {
      id: nanoid(),
      title: "Your demo is active",
      message: "You have 30 days of full access.",
      to: demo.id,
      seenBy: [],
      createdAt: ago(1 * DAY),
    },
  ]);

  console.log(`
Seeded.
  Admin   /admin/login   admin / admin123
  Users   /user/login    student@local.test, student2@local.test, unpaid@local.test  (password student123)
          demo@local.test (with activity), demo2@local.test (fresh)              (password demo123)
`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
