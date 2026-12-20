#!/usr/bin/env node
/**
 * Безопасная очистка шаблонных и завышенных описаний игроков в PostgreSQL (Вариант 2).
 *
 * Особенности:
 * - По умолчанию работает в режиме DRY-RUN (ничего не меняет, только показывает отчёт и примеры).
 * - С флагом --apply создаёт бэкап-таблицу только изменяемых строк и обновляет всё одной транзакцией.
 * - НЕ добавляет рейтингов и НЕ трогает реальные индивидуальные досье звёзд.
 * - С дополнительным флагом --trim-long аккуратно подрезает сверхдлинные тексты (>360/260/320/280 симв.)
 *   (например, «простыни» по 3 000–4 600 символов у резервистов РПЛ), предварительно сохраняя оригинал в бэкапе.
 *
 * Использование:
 *   DATABASE_URL="postgresql://..." node scripts/cleanup_player_templates.mjs
 *   DATABASE_URL="postgresql://..." node scripts/cleanup_player_templates.mjs --apply
 *   DATABASE_URL="postgresql://..." node scripts/cleanup_player_templates.mjs --apply --trim-long
 */

import pg from "pg";

const args = new Set(process.argv.slice(2));
const APPLY = args.has("--apply");
const TRIM_LONG = args.has("--trim-long");
const DATABASE_URL = String(process.env.DATABASE_URL || process.env.POSTGRES_URL || "").trim();

if (!DATABASE_URL) {
  console.error("Ошибка: не задана переменная окружения DATABASE_URL.");
  process.exit(1);
}

const COMP_LABEL = {
  rpl: "РПЛ (игрок без статуса звезды)",
  fnl: "Первой лиги",
  "2la_gold": "Второй лиги А (Золото)",
  "2la_silver": "Второй лиги А (Серебро)",
  "2lb_1": "Второй лиги Б",
  "2lb_2": "Второй лиги Б",
  "2lb_3": "Второй лиги Б",
  "2lb_4": "Второй лиги Б",
  media: "Медиалиги",
  media_div2: "Медиалиги (Дивизион 2)",
  national: "сборной",
  FREE: "свободных агентов / резерва"
};

function leagueLabel(comp) {
  return COMP_LABEL[comp] || "нижних дивизионов / ротации";
}

function isTopLeague(comp) {
  return comp === "rpl" || comp === "national";
}

// Точные массовые хвалебные шаблоны style, найденные в базе
const TEMPLATE_STYLES = new Set([
  "Диспетчер центра поля с идеальным видением игры и разрезающими передачами",
  "Жесткий опорник-разрушитель, выигрывает подборы и перекрывает зоны контратак",
  "Динамичный полузащитник box-to-box, пашет от штрафной до штрафной без устали",
  "Техничный плеймейкер с дриблингом на носовом платке и поставленным кручёным ударом",
  "Умный позиционный защитник с отличным таймингом перехватов и диагональной передачей",
  "Мощный центральный защитник, доминирует в верховых единоборствах и чистит штрафную",
  "Креативный мотор полузащиты, владеет культурой первого паса, видит свободные зоны и способен нанести плотный дальний удар.",
  "Скоростной латераль с неиссякаемой выносливостью и прицельными навесами в штрафную",
  "Цепкий защитник-волнорез, силён в персональной опеке и отборе в подкате",
  "Неуступчивый в единоборствах защитник, отлично читает траектории передач, силён на втором этаже и надёжен при подстраховке.",
  "Прыгучий голкипер с молниеносной реакцией на линии ворот и смелыми выходами",
  "Хладнокровный страж ворот, уверенно руководит обороной и командует на выходах",
  "Хитрый наконечник атак с голевым чутьём на добиваниях и рикошетах",
  "Классический таранный форвард, продавливает защитников и безупречно играет головой",
  "Юркий второй нападающий, стягивает на себя опекунов и создаёт свободные зоны",
  "Взрывной дрибблер на фланге, разрывает оборону на скорости и смещается под удар",
  "Вратарь современной школы с превосходным первым пасом обеими ногами",
  "Опытный голкипер, силён в отражении пенальти и чтении траекторий дальних ударов",
  "Мобильный центральный полузащитник, связывающий оборону и атаку через контроль мяча.",
  "Жёсткий и неуступчивый центральный защитник, уверенно играющий на втором этаже и при стандартах.",
  "Прыгучий и надёжный вратарь на ленточке, уверенно командует обороной, играет на выходах и точно начинает атаки длинным вводом мяча.",
  "Острый нападающий штрафной площади с голевым чутьём, хорошей дистанционной скоростью и поставленным ударом с обеих ног.",
  "Результативный центральный нападающий с хорошим голевым чутьём и умением открываться за спины защитникам.",
  "Цепкий опорный полузащитник с высоким объёмом черновой работы и качественным первым пасом.",
  "Динамичный правый защитник, цепкий в единоборствах и полезный при кроссах в штрафную.",
  "Быстрый и техничный левый вингер, нацеленный на обыгрыш 1-в-1 и смещения в центр под удар.",
  "Выносливый крайний защитник, надёжный в отборе и активно подключающийся к фланговым атакам.",
  "Острый правый вингер с резким дриблингом и опасными передачами в штрафную площадь.",
  "Творческий атакующий полузащитник с тонким последним пасом и поставленным ударом из-за штрафной.",
  "Уверенный голкипер с хорошей реакцией на линии ворот и грамотным выбором позиции.",
  "сбалансированный, дисциплинированный",
  "надёжный на линии и при выходах"
]);

function neutralStyleByPos(pos, comp) {
  const lg = leagueLabel(comp);
  const weakTail = isTopLeague(comp)
    ? "без подтверждённого статуса лидера, нестабилен под плотным прессингом и в сложных решениях"
    : "медленнее принимает решения под давлением, чаще выбирает простой пас и допускает технический брак против соперников выше классом";

  switch (String(pos || "").toUpperCase()) {
    case "ВР":
      return `Базовый вратарь уровня ${lg}: справляется с рабочими ударами по позиции, но ${isTopLeague(comp) ? "уступает топам на выходах и в игре ногами под прессингом" : "ошибается на выходах, в дальнем вводе мяча и при серии плотных ударов"}.`;
    case "ЦЗ":
      return `Рабочий центральный защитник уровня ${lg}: старается играть просто и через ближнего; ${weakTail}.`;
    case "ЛЗ":
    case "ПЗ":
    case "ЛФЗ":
    case "ПФЗ":
      return `Крайний защитник уровня ${lg}: держит фланг по позиции и редко рискует в обыгрыше; ${weakTail}.`;
    case "ОП":
      return `Опорник черновой работы уровня ${lg}: страхует центр простым пасом; ${weakTail}.`;
    case "ЦП":
      return `Обычный центральный полузащитник уровня ${lg}: играет через короткий безопасный пас; ${weakTail}.`;
    case "АП":
      return `Атакующий полузащитник уровня ${lg}: ищет простые комбинации, но редко вскрывает плотную оборону в одиночку; ${weakTail}.`;
    case "ЛВ":
    case "ПВ":
    case "ЛП":
    case "ПП":
      return `Фланговый игрок уровня ${lg}: делает ставку на беговую работу и простые подачи; в дриблинге 1-в-1 и завершении нестабилен, ${weakTail}.`;
    case "ЦФ":
    case "ЛН":
    case "ПН":
      return `Форвард уровня ${lg}: борется за простые мячи и ждёт передач партнёров; реализация моментов и игра спиной к воротам ограничены, ${weakTail}.`;
    default:
      return `Игрок ротации уровня ${lg}: действует просто и старательно; ${weakTail}.`;
  }
}

function smartTrim(text, maxLen) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  if (s.length <= maxLen) return s;
  const cut = s.slice(0, maxLen);
  const lastDot = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
  if (lastDot >= Math.floor(maxLen * 0.55)) return cut.slice(0, lastDot + 1).trim();
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > 40 ? cut.slice(0, lastSpace) : cut).trim() + "…";
}

function cleanWorldStarComparisons(style) {
  const raw = String(style || "");
  // Удаляем предложения со сравнениями вроде «Ориентир — Кевин Де Брюйне...»
  const rx = /[^.!?\n]*(?<![а-яёa-z])(ориентир\s*[—–-]\s*|напоминает\s+|сравнивают\s+с\s+|второй\s+|новый\s+)(кевин|де\s+брюйн|месси|роналду|холанд|мбаппе|неймар|модрич|салах|беллингем|винисиус|левандовск|бензем|ван\s+дейк)[^.!?\n]*[.!?]?/gi;
  if (!rx.test(raw)) return raw;
  rx.lastIndex = 0;
  return raw.replace(rx, " ").replace(/[ \t]{2,}/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

function computeUpdates(row) {
  const d = row.data || {};
  const comp = row.comp || "FREE";
  const next = { ...d };
  const changes = [];

  // 1. Шаблонные style -> честные по позиции и лиге
  const curStyle = String(d.style || "").trim();
  if (curStyle && TEMPLATE_STYLES.has(curStyle)) {
    next.style = neutralStyleByPos(d.pos, comp);
    changes.push("style:template");
  } else if (curStyle) {
    const cleaned = cleanWorldStarComparisons(curStyle);
    if (cleaned !== curStyle && cleaned.length >= 25) {
      next.style = cleaned;
      changes.push("style:star_comparison");
    }
  }

  // 2. Шаблонные и сломанные form
  const curForm = String(d.form || "").trim();
  if (curForm === "[object Object]") {
    next.form = "Обычный рабочий тонус (статус обновляется по матчам сезона).";
    changes.push("form:broken_object");
  } else if (curForm === "В хорошей спортивной форме, тренируется с полной отдачей") {
    next.form = `Обычная готовность уровня ${leagueLabel(comp)}, без подтверждённой серии результативных матчей.`;
    changes.push("form:template");
  } else if (curForm === "готовится к матчу сборной в отличном тонусе") {
    next.form = "В расположении сборной; готовность оценивается по клубной практике.";
    changes.push("form:national_template");
  }

  // 3. Шаблонный character
  const curChar = String(d.character || "").trim();
  if (curChar === "Дисциплинированный командный игрок, мотивирован на победу") {
    next.character = "Рабочий, без ярко выраженного статуса лидера.";
    changes.push("character:template");
  }

  // 4. Шумовой news вида «Готовится к предстоящему туру в составе «...»
  const curNews = String(d.news || "").trim();
  if (/^Готовится к предстоящему туру в составе/i.test(curNews)) {
    next.news = "";
    changes.push("news:template");
  }

  // 5. Опциональное выравнивание сверхдлинных «простыней» (например, 3 000–4 600 симв.)
  if (TRIM_LONG) {
    const limits = { style: 360, form: 240, stats2y: 300, news: 260 };
    for (const [k, maxLen] of Object.entries(limits)) {
      const val = String(next[k] || "").trim();
      if (val.length > maxLen) {
        next[k] = smartTrim(val, maxLen);
        changes.push(`${k}:trim`);
      }
    }
  }

  return { next, changes };
}

function buildSslConfig(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const mode = u.searchParams.get("sslmode");
    if (mode && mode !== "disable") return { rejectUnauthorized: false };
    if (!mode && /\.(neon\.tech|supabase\.co|supabase\.com|render\.com|railway\.app|rds\.amazonaws\.com|aivencloud\.com)$/i.test(u.hostname)) {
      return { rejectUnauthorized: false };
    }
  } catch {}
  return false;
}

function stripSslMode(rawUrl) {
  try {
    const u = new URL(rawUrl);
    u.searchParams.delete("sslmode");
    u.searchParams.delete("uselibpqcompat");
    return u.toString();
  } catch {
    return rawUrl;
  }
}

async function main() {
  const client = new pg.Client({
    connectionString: stripSslMode(DATABASE_URL),
    ssl: buildSslConfig(DATABASE_URL),
    connectionTimeoutMillis: 15000
  });

  await client.connect();
  try {
    const res = await client.query(`
      SELECT p.id, p.pos, p.team_id, p.data, coalesce(t.comp, 'FREE') AS comp, coalesce(t.name, 'Без клуба') AS team_name
      FROM players p
      LEFT JOIN teams t ON t.id = p.team_id
      ORDER BY p.pos, p.id
    `);

    const toUpdate = [];
    const reasonCounts = {};
    const byComp = {};

    for (const row of res.rows) {
      const { next, changes } = computeUpdates(row);
      if (!changes.length) continue;
      toUpdate.push({ id: row.id, name: row.data?.name || row.id, team: row.team_name, comp: row.comp, prev: row.data, next, changes });
      byComp[row.comp] = (byComp[row.comp] || 0) + 1;
      for (const ch of changes) reasonCounts[ch] = (reasonCounts[ch] || 0) + 1;
    }

    console.log(`Режим: ${APPLY ? "APPLY (запись в БД)" : "DRY-RUN (только просмотр)"}`);
    console.log(`Обрезка длинных досье (--trim-long): ${TRIM_LONG ? "ВКЛ" : "ВЫКЛ"}`);
    console.log(`Всего игроков: ${res.rows.length}`);
    console.log(`Будет обновлено игроков: ${toUpdate.length}`);
    console.log("По типам правок:", JSON.stringify(reasonCounts, null, 2));
    console.log("По лигам:", JSON.stringify(byComp, null, 2));

    console.log("\nПримеры (до → после):");
    const sampleRpl = toUpdate.filter((x) => x.comp === "rpl").slice(0, 4);
    const sampleOther = toUpdate.filter((x) => x.comp !== "rpl").slice(0, 4);
    for (const item of [...sampleRpl, ...sampleOther]) {
      console.log(`\n• ${item.name} (${item.team}, ${item.comp}) [${item.changes.join(", ")}]`);
      if (item.prev.style !== item.next.style) {
        console.log(`  style ДО:    ${String(item.prev.style || "").slice(0, 140)}`);
        console.log(`  style ПОСЛЕ: ${String(item.next.style || "").slice(0, 140)}`);
      }
      if (item.prev.form !== item.next.form) {
        console.log(`  form ДО:     ${String(item.prev.form || "").slice(0, 120)}`);
        console.log(`  form ПОСЛЕ:  ${String(item.next.form || "").slice(0, 120)}`);
      }
    }

    if (!APPLY) {
      console.log("\nНичего не изменено. Чтобы применить правки, запустите с флагом --apply");
      return;
    }
    if (!toUpdate.length) {
      console.log("\nНет строк для обновления.");
      return;
    }

    const stamp = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
    const backupTable = `players_backup_tpl_${stamp}`;

    await client.query("BEGIN");
    await client.query(`CREATE TABLE ${backupTable} (id text PRIMARY KEY, pos integer NOT NULL, data jsonb NOT NULL)`);

    const ids = toUpdate.map((x) => x.id);
    await client.query(
      `INSERT INTO ${backupTable} (id, pos, data) SELECT id, pos, data FROM players WHERE id = ANY($1::text[])`,
      [ids]
    );

    const CHUNK = 250;
    for (let i = 0; i < toUpdate.length; i += CHUNK) {
      const part = toUpdate.slice(i, i + CHUNK);
      const pIds = part.map((x) => x.id);
      const pData = part.map((x) => JSON.stringify(x.next));
      await client.query(
        `UPDATE players AS p
         SET data = u.data::jsonb
         FROM unnest($1::text[], $2::text[]) AS u(id, data)
         WHERE p.id = u.id`,
        [pIds, pData]
      );
    }

    await client.query("COMMIT");
    console.log(`\nГотово! Обновлено строк: ${toUpdate.length}`);
    console.log(`Резервная копия сохранена в таблице: ${backupTable}`);
    console.log(`\nОткат (если понадобится):`);
    console.log(`  UPDATE players p SET data = b.data FROM ${backupTable} b WHERE p.id = b.id;`);
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end().catch(() => {});
  }
}

main().catch((e) => {
  console.error("Ошибка выполнения:", e?.message || e);
  process.exit(1);
});
