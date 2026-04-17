import { NextResponse } from "next/server";
import fs from "fs";
import path from "path";

// 법령 DB 로드 (서버 시작 시 1회)
let LAWS_DB = null;
function getLawsDB() {
  if (!LAWS_DB) {
    const filePath = path.join(process.cwd(), "app", "data", "laws.json");
    LAWS_DB = JSON.parse(fs.readFileSync(filePath, "utf-8"));
  }
  return LAWS_DB;
}

/* ═══════════════════════════════════════════════
   1. 질의 분류: 짧은 질문 vs 문서 분석
   ═══════════════════════════════════════════════ */
function classifyInput(text) {
  if (!text || text.length < 80) return "question";
  // 계약서/약관/조항 등 문서성 키워드가 있으면 분석
  const docSignals = ["제1조", "제2조", "제3조", "조항", "계약서", "약관", "갑", "을", "병", "당사자", "계약기간", "효력", "조건", "의무", "권리", "위반", "손해배상", "비밀유지", "기밀"];
  const count = docSignals.filter((s) => text.includes(s)).length;
  if (count >= 2 || text.length > 300) return "analysis";
  return "question";
}

/* ═══════════════════════════════════════════════
   2. 짧은 질문 처리 — 법령 DB에서 관련 정보 검색
   ═══════════════════════════════════════════════ */
function handleQuestion(text, db) {
  const lower = text.toLowerCase();

  // common_qa 매칭
  for (const qa of db.common_qa || []) {
    const matched = qa.keywords.filter((kw) => lower.includes(kw.toLowerCase()));
    if (matched.length >= 2 || (matched.length === 1 && qa.keywords.length <= 2)) {
      return { text: qa.answer, analysis: null };
    }
  }

  // 법령별 키워드 매칭으로 관련 조항 찾기
  const results = [];
  for (const [lawId, law] of Object.entries(db.laws)) {
    const matchedKeywords = law.keywords.filter((kw) => lower.includes(kw.toLowerCase()));
    if (matchedKeywords.length > 0) {
      // 매칭된 키워드와 관련된 조항 찾기
      for (const article of law.articles) {
        const articleText = `${article.title} ${article.content} ${article.key_requirements.join(" ")}`.toLowerCase();
        const relevance = matchedKeywords.filter((kw) => articleText.includes(kw.toLowerCase())).length;
        if (relevance > 0) {
          results.push({ law, article, relevance, matchedKeywords });
        }
      }
    }
  }

  if (results.length === 0) {
    return {
      text: "입력하신 내용과 직접 관련된 법령 조항을 찾지 못했습니다. 좀 더 구체적으로 질문해 주시거나, 검토할 문서를 직접 입력해 주세요.\n\n현재 검토 가능한 법령:\n🔒 개인정보 보호법\n📡 전기통신사업법\n🌐 정보통신망법\n⚖️ 공정거래법\n👷 근로기준법\n🤝 하도급법",
      analysis: null,
    };
  }

  // 관련도 높은 순 정렬
  results.sort((a, b) => b.relevance - a.relevance);
  const top = results.slice(0, 5);

  let answer = "";
  const seenLaws = new Set();

  for (const { law, article } of top) {
    if (!seenLaws.has(law.id)) {
      answer += `\n${law.icon} **${law.name}**\n`;
      seenLaws.add(law.id);
    }
    answer += `\n📌 ${article.article} (${article.title})\n${article.content}\n`;
    if (article.key_requirements.length > 0) {
      answer += `\n핵심 요건: ${article.key_requirements.join(", ")}\n`;
    }
    if (article.penalty) {
      answer += `⚠️ 위반 시: ${article.penalty}\n`;
    }
  }

  answer += "\n\n💡 SKT 통신사업자로서 개인정보 대량 처리, 통신비밀 보호 등 특수성을 고려하여 검토하시기 바랍니다.";
  answer += "\n\n---\n더 상세한 분석이 필요하시면 관련 문서(계약서, 약관 등)를 직접 입력해 주세요.";

  return { text: answer.trim(), analysis: null };
}

/* ═══════════════════════════════════════════════
   3. 문서 분석 — 패턴 매칭 + 체크리스트 생성
   ═══════════════════════════════════════════════ */
function analyzeDocument(text, db) {
  const issues = [];
  const checklist = [];
  let issueId = 0;

  // 각 법령별로 패턴 매칭
  for (const [lawId, law] of Object.entries(db.laws)) {
    // 키워드 매칭으로 관련성 판단
    const matchedKeywords = law.keywords.filter((kw) => text.includes(kw));
    const isRelevant = matchedKeywords.length >= 1;

    // risk_patterns 매칭
    for (const rp of law.risk_patterns || []) {
      try {
        const regex = new RegExp(rp.pattern, "gi");
        const matches = text.match(regex);
        if (matches && matches.length > 0) {
          issueId++;
          const relatedArticle = law.articles.find((a) => a.article === rp.article);
          issues.push({
            id: issueId,
            title: rp.issue,
            description: `문서에서 "${matches[0]}" 등의 표현이 감지되었습니다. ${relatedArticle ? relatedArticle.content.slice(0, 100) + "..." : "관련 법령을 확인하세요."}`,
            risk_level: rp.severity,
            severity_score: rp.severity === "high" ? 8 : rp.severity === "medium" ? 5 : 3,
            violation_type: "ambiguity",
            related_law: law.name,
            related_law_id: lawId,
            clause: rp.article,
            clause_detail: relatedArticle ? relatedArticle.title : "",
            recommendation: relatedArticle ? `${relatedArticle.key_requirements.join(", ")} 요건을 충족하는지 확인하세요.` : "관련 조항을 확인하세요.",
            sample_clause: relatedArticle?.check_items?.[0] ? `검토 포인트: ${relatedArticle.check_items[0]}` : "",
            matched_text: matches[0],
          });
        }
      } catch {}
    }

    // 체크리스트 생성 (관련 법령에 대해서만)
    if (isRelevant) {
      for (const article of law.articles) {
        const articleKeywords = article.key_requirements.concat([article.title]);
        const found = articleKeywords.some((kw) => text.includes(kw));
        const hasIssue = issues.some((i) => i.related_law_id === lawId && i.clause === article.article);

        checklist.push({
          category: lawId,
          item: `${article.title} 관련 사항이 적절히 반영되어 있는가`,
          status: hasIssue ? "warning" : found ? "pass" : "not_applicable",
          note: hasIssue ? "관련 이슈가 감지되었습니다" : found ? "관련 내용이 문서에 포함되어 있습니다" : "해당 사항 없음",
          article: article.article,
        });
      }
    }
  }

  // 특수 패턴 감지 (법령 무관)
  const specialPatterns = [
    { pattern: /손해배상.*제한|면책|책임.*제한|배상.*한도/gi, issue: "손해배상 제한 조항", desc: "손해배상 범위를 부당하게 제한하는 조항이 있을 수 있습니다.", severity: "medium" },
    { pattern: /준거법|관할.*법원|중재/gi, issue: "분쟁해결 조항", desc: "준거법, 관할법원, 중재 조항을 확인해야 합니다.", severity: "low" },
    { pattern: /자동.*갱신|자동.*연장|묵시.*갱신/gi, issue: "자동 갱신 조항", desc: "계약 자동 갱신 조항의 적정성을 검토해야 합니다.", severity: "low" },
    { pattern: /비밀유지|기밀|NDA|confidential/gi, issue: "비밀유지 조항", desc: "비밀유지 의무의 범위와 기간이 적절한지 확인하세요.", severity: "low" },
    { pattern: /위약금|위약벌|계약.*해지.*시.*지급/gi, issue: "위약금 조항", desc: "위약금이 과도하지 않은지 확인하세요.", severity: "medium" },
  ];

  for (const sp of specialPatterns) {
    const matches = text.match(sp.pattern);
    if (matches) {
      issueId++;
      issues.push({
        id: issueId,
        title: sp.issue,
        description: sp.desc,
        risk_level: sp.severity,
        severity_score: sp.severity === "high" ? 7 : sp.severity === "medium" ? 4 : 2,
        violation_type: "ambiguity",
        related_law: "일반 계약법",
        related_law_id: "general",
        clause: "-",
        clause_detail: "",
        recommendation: sp.desc,
        sample_clause: "",
        matched_text: matches[0],
      });
    }
  }

  // 리스크 점수 계산
  const highCount = issues.filter((i) => i.risk_level === "high").length;
  const mediumCount = issues.filter((i) => i.risk_level === "medium").length;
  const riskScore = Math.min(10, Math.round(highCount * 2.5 + mediumCount * 1.2 + 1));
  const overallRisk = riskScore >= 7 ? "high" : riskScore >= 4 ? "medium" : "low";

  // 우선 시정 항목
  const priorityActions = issues
    .filter((i) => i.risk_level === "high")
    .slice(0, 3)
    .map((i) => `${i.related_law} ${i.clause}: ${i.title}`);

  // 문서 요약 생성
  const relatedLaws = [...new Set(issues.map((i) => i.related_law))];
  const summary = `총 ${issues.length}건의 컴플라이언스 이슈가 감지되었습니다. ${relatedLaws.length > 0 ? `관련 법령: ${relatedLaws.join(", ")}. ` : ""}위험도 높은 이슈 ${highCount}건, 중간 ${mediumCount}건이 확인되었으며 ${overallRisk === "high" ? "법무팀의 상세 검토가 권고됩니다." : overallRisk === "medium" ? "일부 조항의 수정 검토가 필요합니다." : "전반적으로 큰 리스크는 감지되지 않았습니다."}`;

  return {
    text: null,
    analysis: {
      type: "analysis",
      summary,
      overall_risk: overallRisk,
      risk_score: riskScore,
      issues: issues.sort((a, b) => b.severity_score - a.severity_score),
      checklist: checklist.filter((c) => c.status !== "not_applicable"),
      needs_legal_review: highCount >= 2 || riskScore >= 6,
      legal_review_reason: highCount >= 2
        ? `고위험 이슈 ${highCount}건 감지 — 법무팀의 상세 검토가 필요합니다.`
        : riskScore >= 6
        ? "리스크 점수가 높아 전문가 검토가 권고됩니다."
        : "",
      priority_actions: priorityActions,
      analyzed_at: new Date().toISOString(),
      db_version: LAWS_DB?.version || "unknown",
    },
  };
}

/* ═══════════════════════════════════════════════
   API Route Handler
   ═══════════════════════════════════════════════ */
export async function POST(request) {
  try {
    const body = await request.json();
    const { message, fileData, fileType } = body;

    const db = getLawsDB();
    const text = fileData && fileType === "text" ? `${message || ""}\n${fileData}` : message || "";

    if (!text.trim()) {
      return NextResponse.json({ error: "메시지를 입력해주세요." }, { status: 400 });
    }

    // PDF는 텍스트 추출 불가 → 안내 메시지
    if (fileType === "pdf") {
      return NextResponse.json({
        text: "현재 PDF 파일은 텍스트 기반 분석만 지원됩니다. PDF 내용을 복사하여 텍스트로 붙여넣어 주시면 분석해 드리겠습니다.\n\n또는 TXT, DOC 형식의 파일을 첨부해 주세요.",
        analysis: null,
      });
    }

    const inputType = classifyInput(text);

    if (inputType === "question") {
      const result = handleQuestion(text, db);
      return NextResponse.json(result);
    } else {
      const result = analyzeDocument(text, db);
      return NextResponse.json(result);
    }
  } catch (error) {
    console.error("Analysis Error:", error);
    return NextResponse.json(
      { error: `분석 중 오류: ${error.message}` },
      { status: 500 }
    );
  }
}

// 법령 DB 정보 조회 (GET)
export async function GET() {
  try {
    const db = getLawsDB();
    return NextResponse.json({
      version: db.version,
      last_updated: db.last_updated,
      laws: Object.entries(db.laws).map(([id, law]) => ({
        id,
        name: law.name,
        icon: law.icon,
        article_count: law.articles.length,
        pattern_count: law.risk_patterns?.length || 0,
      })),
    });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
