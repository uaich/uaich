import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const STATS_DIR = path.join(REPO_ROOT, "stats");
const README_PATH = path.join(REPO_ROOT, "README.md");
const RECENT_COMMITS_START = "<!-- RECENT_COMMITS:START -->";
const RECENT_COMMITS_END = "<!-- RECENT_COMMITS:END -->";
const MAX_RECENT_COMMITS = 10;
const MAX_COMMITS_PER_REPO = 4;

const LANG_COLORS = {
  TypeScript: "#3178c6",
  Python: "#3572A5",
  PLpgSQL: "#336790",
  HTML: "#e34c26",
  Jinja: "#a52a22",
  CSS: "#663399",
  SCSS: "#c6538c",
  Makefile: "#427819",
  Dockerfile: "#384d54",
  Shell: "#89e051",
  JavaScript: "#f1e05a",
  "Jupyter Notebook": "#DA5B0B",
  Java: "#b07219",
  "C++": "#f34b7d",
  C: "#555555",
  R: "#198CE7",
  TeX: "#3D6117",
  Go: "#00ADD8",
  Rust: "#dea584",
  PowerShell: "#012456",
};

function resolveToken() {
  if (process.env.STATS_TOKEN) return process.env.STATS_TOKEN.trim();
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN.trim();
  try {
    const out = execSync("git credential fill", {
      input: "protocol=https\nhost=github.com\n\n",
      encoding: "utf8",
    });
    const line = out.split(/\r?\n/).find((l) => l.startsWith("password="));
    if (line) return line.slice("password=".length).trim();
  } catch {
    // ignore
  }
  return "";
}

async function ghJson(url, token) {
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      "User-Agent": "uaich-profile-stats",
      Accept: "application/vnd.github+json",
    },
  });
  if (!res.ok) {
    throw new Error(`GitHub API ${res.status} for ${url}`);
  }
  return res.json();
}

async function ghGraphql(query, token) {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "User-Agent": "uaich-profile-stats",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query }),
  });
  if (!res.ok) {
    throw new Error(`GitHub GraphQL ${res.status}`);
  }
  return res.json();
}

function escapeXml(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function escapeHtml(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function truncateText(str, maxLen) {
  if (str.length <= maxLen) return str;
  return `${str.slice(0, maxLen - 1).trimEnd()}…`;
}

function isAutomatedBotCommit(message) {
  const firstLine = String(message || "").split(/\r?\n/)[0].trim();
  return /^(koi:|stats:|readme:\s*refresh)/i.test(firstLine);
}

function selectRecentPublicCommits(commits) {
  const sorted = [...commits]
    .filter((c) => !c.isPrivate && !isAutomatedBotCommit(c.message))
    .sort((a, b) => b.timestamp - a.timestamp);

  const selected = [];
  const perRepoCount = new Map();
  const deferred = [];

  for (const commit of sorted) {
    const count = perRepoCount.get(commit.repoFullName) || 0;
    if (count < MAX_COMMITS_PER_REPO) {
      selected.push(commit);
      perRepoCount.set(commit.repoFullName, count + 1);
      if (selected.length >= MAX_RECENT_COMMITS) break;
    } else {
      deferred.push(commit);
    }
  }

  // If fewer than MAX_RECENT_COMMITS across repos, backfill chronologically from deferred commits
  if (selected.length < MAX_RECENT_COMMITS) {
    for (const commit of deferred) {
      selected.push(commit);
      if (selected.length >= MAX_RECENT_COMMITS) break;
    }
    selected.sort((a, b) => b.timestamp - a.timestamp);
  }

  return selected;
}

function renderRecentCommitsHtml(commits, summary) {
  if (!commits.length) {
    return [
      "<p><sub>No recent public commits found yet.</sub></p>",
    ].join("\n");
  }

  const rows = commits
    .map((c) => {
      const subject = truncateText(c.message.split(/\r?\n/)[0].trim() || "(no message)", 76);
      return [
        "    <tr>",
        `      <td><a href="${escapeHtml(c.repoUrl)}"><b>${escapeHtml(c.repoName)}</b></a></td>`,
        `      <td><a href="${escapeHtml(c.commitUrl)}"><code>${escapeHtml(c.shortSha)}</code></a> ${escapeHtml(subject)}</td>`,
        `      <td align="right" nowrap="nowrap"><sub>${escapeHtml(formatDateLabel(c.day))}</sub></td>`,
        "    </tr>",
      ].join("\n");
    })
    .join("\n");

  return [
    "<table>",
    "  <thead>",
    "    <tr>",
    '      <th align="left">Repository</th>',
    '      <th align="left">Commit</th>',
    '      <th align="right">Date</th>',
    "    </tr>",
    "  </thead>",
    "  <tbody>",
    rows,
    "  </tbody>",
    "</table>",
    "",
    `<p align="center"><sub>Auto-updated every 24h via GitHub Actions &nbsp;•&nbsp; Tracking <b>${summary.uniqueCommits.toLocaleString("en-US")}</b> commits across <b>${summary.contributedRepos}</b> repositories (<b>${summary.privateCommits.toLocaleString("en-US")}</b> private)</sub></p>`,
  ].join("\n");
}

function updateReadmeRecentCommits(commits, summary) {
  if (!fs.existsSync(README_PATH)) return false;
  const readme = fs.readFileSync(README_PATH, "utf8");
  const startIdx = readme.indexOf(RECENT_COMMITS_START);
  const endIdx = readme.indexOf(RECENT_COMMITS_END);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    console.log("README markers not found; skipping README Recent Commits update.");
    return false;
  }

  const lineEnding = readme.includes("\r\n") ? "\r\n" : "\n";
  const rendered = renderRecentCommitsHtml(commits, summary).replaceAll("\n", lineEnding);
  const replacement = `${RECENT_COMMITS_START}${lineEnding}${rendered}${lineEnding}${RECENT_COMMITS_END}`;
  const updated =
    readme.slice(0, startIdx) + replacement + readme.slice(endIdx + RECENT_COMMITS_END.length);

  if (updated !== readme) {
    fs.writeFileSync(README_PATH, updated, "utf8");
    return true;
  }
  return false;
}

function formatDateLabel(isoDay) {
  if (!isoDay) return "N/A";
  const dt = new Date(`${isoDay}T00:00:00Z`);
  return dt.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

function formatShortDate(isoDay) {
  if (!isoDay) return "N/A";
  const dt = new Date(`${isoDay}T00:00:00Z`);
  return dt.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

function computeRank(contributions) {
  if (contributions >= 500) return { label: "S", progress: 0.92 };
  if (contributions >= 250) return { label: "A+", progress: 0.85 };
  if (contributions >= 150) return { label: "A", progress: 0.78 };
  if (contributions >= 75) return { label: "B+", progress: 0.65 };
  return { label: "B", progress: 0.5 };
}

function renderGithubStatsSvg(data) {
  const { totalContributions, uniqueCommits, privateCommits, prsAuthored, ownedRepos, contributedRepos, activeDays } = data;
  const rank = computeRank(totalContributions);
  const radius = 40;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = (circumference * (1 - rank.progress)).toFixed(1);

  const rows = [
    { label: "Total Contributions (1y):", value: totalContributions.toLocaleString("en-US"), color: "#38bdf8" },
    { label: "Total Commits (All Repos):", value: uniqueCommits.toLocaleString("en-US"), color: "#70a5fd" },
    { label: "Private Repo Commits:", value: privateCommits.toLocaleString("en-US"), color: "#d4b475" },
    { label: "Pull Requests Authored:", value: prsAuthored.toLocaleString("en-US"), color: "#38bdf8" },
    { label: "Repositories (Owned / Active):", value: `${ownedRepos} / ${contributedRepos}`, color: "#70a5fd" },
    { label: "Active Coding Days:", value: `${activeDays} days`, color: "#d4b475" },
  ];

  const rowsSvg = rows
    .map((r, i) => {
      const y = 66 + i * 22;
      return `
    <g transform="translate(25, ${y})">
      <circle cx="5" cy="-4" r="3.5" fill="${r.color}" />
      <text x="17" y="0" class="stat-label">${escapeXml(r.label)}</text>
      <text x="276" y="0" text-anchor="end" class="stat-value">${escapeXml(r.value)}</text>
    </g>`;
    })
    .join("");

  return `<svg width="467" height="205" viewBox="0 0 467 205" fill="none" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Urjit Aich's GitHub Stats (Public + Private)">
  <style>
    .header { font: 700 17px 'Segoe UI', Ubuntu, Sans-Serif; fill: #70a5fd; }
    .sub { font: 500 10.5px 'Segoe UI', Ubuntu, Sans-Serif; fill: #64748b; }
    .stat-label { font: 600 12.5px 'Segoe UI', Ubuntu, Sans-Serif; fill: #a9b1d6; }
    .stat-value { font: 700 12.5px 'Segoe UI', Ubuntu, Sans-Serif; fill: #f1f5f9; }
    .rank-text { font: 800 22px 'Segoe UI', Ubuntu, Sans-Serif; fill: #f1f5f9; }
    .rank-sub { font: 600 10px 'Segoe UI', Ubuntu, Sans-Serif; fill: #70a5fd; }
  </style>
  <rect x="0.5" y="0.5" rx="6" width="466" height="204" fill="#1a1b27" stroke="#1e3a5f" stroke-width="1"/>
  <text x="25" y="34" class="header">Urjit Aich's GitHub Stats</text>
  <text x="25" y="48" class="sub">Includes public + private repositories</text>
  ${rowsSvg}
  <g transform="translate(388, 112)">
    <circle cx="0" cy="0" r="${radius}" stroke="#1e293b" stroke-width="6" fill="none"/>
    <circle cx="0" cy="0" r="${radius}" stroke="#38bdf8" stroke-width="6" stroke-linecap="round"
      stroke-dasharray="${circumference.toFixed(1)}" stroke-dashoffset="${dashOffset}"
      transform="rotate(-90)" fill="none"/>
    <text x="0" y="6" text-anchor="middle" class="rank-text">${escapeXml(rank.label)}</text>
    <text x="0" y="56" text-anchor="middle" class="rank-sub">ALL-REPO TIER</text>
  </g>
</svg>
`;
}

function renderTopLangsSvg(langEntries) {
  const totalBytes = langEntries.reduce((sum, [, b]) => sum + b, 0) || 1;
  const top5 = langEntries.slice(0, 5);
  const otherBytes = langEntries.slice(5).reduce((sum, [, b]) => sum + b, 0);
  const displayLangs =
    otherBytes > 0 ? [...top5, ["Other", otherBytes]] : top5;

  const barWidth = 280;
  let cursorX = 25;
  const barSegments = displayLangs
    .map(([lang, bytes]) => {
      const w = Math.max(2, (bytes / totalBytes) * barWidth);
      const color = LANG_COLORS[lang] || "#64748b";
      const rect = `<rect x="${cursorX.toFixed(2)}" y="62" width="${w.toFixed(2)}" height="9" fill="${color}" />`;
      cursorX += w;
      return rect;
    })
    .join("\n    ");

  const legendItems = displayLangs
    .map(([lang, bytes], idx) => {
      const col = idx % 2;
      const row = Math.floor(idx / 2);
      const x = 25 + col * 145;
      const y = 96 + row * 28;
      const pct = ((bytes / totalBytes) * 100).toFixed(1);
      const color = LANG_COLORS[lang] || "#64748b";
      return `
    <g transform="translate(${x}, ${y})">
      <circle cx="5" cy="-4" r="4.5" fill="${color}" />
      <text x="15" y="0" class="lang-name">${escapeXml(lang)} ${pct}%</text>
    </g>`;
    })
    .join("");

  return `<svg width="330" height="205" viewBox="0 0 330 205" fill="none" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Most Used Languages (Public + Private)">
  <style>
    .header { font: 700 17px 'Segoe UI', Ubuntu, Sans-Serif; fill: #70a5fd; }
    .sub { font: 500 10.5px 'Segoe UI', Ubuntu, Sans-Serif; fill: #64748b; }
    .lang-name { font: 600 12px 'Segoe UI', Ubuntu, Sans-Serif; fill: #a9b1d6; }
  </style>
  <defs>
    <clipPath id="bar-clip">
      <rect x="25" y="62" width="${barWidth}" height="9" rx="4.5" />
    </clipPath>
  </defs>
  <rect x="0.5" y="0.5" rx="6" width="329" height="204" fill="#1a1b27" stroke="#1e3a5f" stroke-width="1"/>
  <text x="25" y="34" class="header">Most Used Languages</text>
  <text x="25" y="48" class="sub">Across all owned public + private repos</text>
  <g clip-path="url(#bar-clip)">
    ${barSegments}
  </g>
  ${legendItems}
</svg>
`;
}

function renderStreakSvg(data) {
  const {
    totalContributions,
    currentStreak,
    longestStreak,
    firstDay,
    lastDay,
    currentStreakRange,
    longestStreakRange,
  } = data;

  return `<svg width="495" height="195" viewBox="0 0 495 195" fill="none" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Contribution Streak (Public + Private)">
  <style>
    .num { font: 700 28px 'Segoe UI', Ubuntu, Sans-Serif; fill: #f1f5f9; }
    .num-accent { font: 700 28px 'Segoe UI', Ubuntu, Sans-Serif; fill: #38bdf8; }
    .title { font: 600 13px 'Segoe UI', Ubuntu, Sans-Serif; fill: #70a5fd; }
    .title-accent { font: 700 13px 'Segoe UI', Ubuntu, Sans-Serif; fill: #d4b475; }
    .date { font: 500 11px 'Segoe UI', Ubuntu, Sans-Serif; fill: #94a3b8; }
  </style>
  <rect x="0.5" y="0.5" rx="6" width="494" height="194" fill="#1a1b27" stroke="#1e3a5f" stroke-width="1"/>
  <line x1="165" y1="28" x2="165" y2="167" stroke="#1e3a5f" stroke-width="1"/>
  <line x1="330" y1="28" x2="330" y2="167" stroke="#1e3a5f" stroke-width="1"/>

  <!-- Left: Total Contributions -->
  <text x="82.5" y="76" text-anchor="middle" class="num">${escapeXml(totalContributions.toLocaleString("en-US"))}</text>
  <text x="82.5" y="108" text-anchor="middle" class="title">Total Contributions</text>
  <text x="82.5" y="132" text-anchor="middle" class="date">${escapeXml(formatShortDate(firstDay))} – ${escapeXml(formatDateLabel(lastDay))}</text>

  <!-- Center: Current Streak -->
  <circle cx="247.5" cy="68" r="34" stroke="#d4b475" stroke-width="4" fill="none"/>
  <text x="247.5" y="77" text-anchor="middle" class="num-accent">${escapeXml(currentStreak)}</text>
  <text x="247.5" y="124" text-anchor="middle" class="title-accent">Current Streak</text>
  <text x="247.5" y="146" text-anchor="middle" class="date">${escapeXml(currentStreakRange)}</text>

  <!-- Right: Longest Streak -->
  <text x="412.5" y="76" text-anchor="middle" class="num">${escapeXml(longestStreak)}</text>
  <text x="412.5" y="108" text-anchor="middle" class="title">Longest Streak</text>
  <text x="412.5" y="132" text-anchor="middle" class="date">${escapeXml(longestStreakRange)}</text>
</svg>
`;
}

async function main() {
  const token = resolveToken();
  if (!token) {
    console.log("No STATS_TOKEN or local git credential found; skipping stats update.");
    process.exit(0);
  }

  const viewerRes = await ghGraphql(
    `query {
      viewer {
        login
        contributionsCollection {
          contributionCalendar { totalContributions }
        }
      }
    }`,
    token
  );

  const login = viewerRes.data.viewer.login;
  const calendarContribs =
    viewerRes.data.viewer.contributionsCollection?.contributionCalendar?.totalContributions ?? 0;

  const extraEmails = (process.env.AUTHOR_EMAILS || "urjit.aich@gmail.com")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const authors = [login, ...extraEmails];

  const repos = [];
  let repoPage = 1;
  while (true) {
    const pageRepos = await ghJson(
      `https://api.github.com/user/repos?per_page=100&page=${repoPage}&affiliation=owner,collaborator,organization_member`,
      token
    );
    repos.push(...pageRepos.filter((r) => !r.fork));
    if (pageRepos.length < 100) break;
    repoPage++;
  }

  const seenShas = new Set();
  const privateShas = new Set();
  const commitRecords = [];
  const dayCounts = new Map();
  const langs = new Map();
  let ownedRepos = 0;
  let ownedStars = 0;
  let contributedRepos = 0;

  for (const repo of repos) {
    const isOwner = repo.owner.login === login;
    if (isOwner) {
      ownedRepos++;
      ownedStars += repo.stargazers_count || 0;
      const repoLangs = await ghJson(`https://api.github.com/repos/${repo.full_name}/languages`, token);
      for (const [lang, bytes] of Object.entries(repoLangs)) {
        langs.set(lang, (langs.get(lang) || 0) + bytes);
      }
    }

    const branches = await ghJson(`https://api.github.com/repos/${repo.full_name}/branches?per_page=100`, token);
    if (!Array.isArray(branches) || branches.length === 0) continue;

    let repoHasCommit = false;
    for (const branch of branches) {
      for (const author of authors) {
        let page = 1;
        while (true) {
          let batch;
          try {
            batch = await ghJson(
              `https://api.github.com/repos/${repo.full_name}/commits?sha=${encodeURIComponent(
                branch.commit.sha
              )}&author=${encodeURIComponent(author)}&per_page=100&page=${page}`,
              token
            );
          } catch (err) {
            if (String(err.message).includes(" 409 ")) break;
            throw err;
          }
          for (const commit of batch) {
            repoHasCommit = true;
            if (repo.private) privateShas.add(commit.sha);
            if (!seenShas.has(commit.sha)) {
              seenShas.add(commit.sha);
              const dateIso = commit.commit.author.date;
              const day = new Date(dateIso).toISOString().slice(0, 10);
              dayCounts.set(day, (dayCounts.get(day) || 0) + 1);
              commitRecords.push({
                sha: commit.sha,
                shortSha: commit.sha.slice(0, 7),
                repoName: repo.name,
                repoFullName: repo.full_name,
                repoUrl: repo.html_url,
                commitUrl: commit.html_url,
                message: commit.commit.message || "",
                day,
                timestamp: Date.parse(dateIso) || 0,
                isPrivate: Boolean(repo.private),
              });
            }
          }
          if (batch.length < 100) break;
          page++;
        }
      }
    }
    if (repoHasCommit) contributedRepos++;
  }

  const prs = await ghJson(
    `https://api.github.com/search/issues?q=author:${encodeURIComponent(login)}+type:pr&per_page=100`,
    token
  );
  const issues = await ghJson(
    `https://api.github.com/search/issues?q=author:${encodeURIComponent(login)}+type:issue&per_page=100`,
    token
  );

  for (const pr of prs.items || []) {
    const day = new Date(pr.created_at).toISOString().slice(0, 10);
    dayCounts.set(day, (dayCounts.get(day) || 0) + 1);
  }
  for (const r of repos.filter((x) => x.owner.login === login)) {
    const day = new Date(r.created_at).toISOString().slice(0, 10);
    dayCounts.set(day, (dayCounts.get(day) || 0) + 1);
  }

  const sortedDays = [...dayCounts.keys()].sort();
  let longest = 0;
  let longestStart = sortedDays[0];
  let longestEnd = sortedDays[0];
  let cur = 0;
  let curStart = sortedDays[0];
  let prev = null;

  for (const d of sortedDays) {
    const dt = new Date(`${d}T00:00:00Z`);
    if (prev && (dt - prev) / 86400000 === 1) {
      cur++;
    } else {
      cur = 1;
      curStart = d;
    }
    if (cur >= longest) {
      longest = cur;
      longestStart = curStart;
      longestEnd = d;
    }
    prev = dt;
  }

  const todayStr = new Date().toISOString().slice(0, 10);
  const yesterdayStr = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const lastDay = sortedDays[sortedDays.length - 1];
  const hasActiveStreak = lastDay === todayStr || lastDay === yesterdayStr;
  const currentStreak = hasActiveStreak ? cur : 0;
  const currentStreakRange = hasActiveStreak
    ? `${formatShortDate(curStart)} – ${formatShortDate(lastDay)}`
    : "No active streak";
  const longestStreakRange = `${formatShortDate(longestStart)} – ${formatShortDate(longestEnd)}`;

  // Combined contributions across commits + PRs + issues + owned repos, floored by GitHub calendar if private calendar is enabled
  const computedEvents = seenShas.size + (prs.total_count || 0) + (issues.total_count || 0) + ownedRepos;
  const totalContributions = Math.max(computedEvents, calendarContribs);

  const summary = {
    totalContributions,
    uniqueCommits: seenShas.size,
    privateCommits: privateShas.size,
    prsAuthored: prs.total_count || 0,
    issuesAuthored: issues.total_count || 0,
    ownedRepos,
    contributedRepos,
    activeDays: sortedDays.length,
    starsEarned: ownedStars,
    firstDay: sortedDays[0],
    lastDay,
    currentStreak,
    longestStreak: longest,
    currentStreakRange,
    longestStreakRange,
  };

  const langEntries = [...langs.entries()].sort((a, b) => b[1] - a[1]);
  const recentPublicCommits = selectRecentPublicCommits(commitRecords);

  fs.mkdirSync(STATS_DIR, { recursive: true });
  fs.writeFileSync(path.join(STATS_DIR, "github-stats.svg"), renderGithubStatsSvg(summary), "utf8");
  fs.writeFileSync(path.join(STATS_DIR, "top-langs.svg"), renderTopLangsSvg(langEntries), "utf8");
  fs.writeFileSync(path.join(STATS_DIR, "streak.svg"), renderStreakSvg(summary), "utf8");
  const readmeUpdated = updateReadmeRecentCommits(recentPublicCommits, summary);

  console.log(
    "Generated stats SVGs & recent commits:",
    JSON.stringify(
      {
        ...summary,
        topLanguages: langEntries.slice(0, 6),
        recentPublicCommitsCount: recentPublicCommits.length,
        readmeUpdated,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
