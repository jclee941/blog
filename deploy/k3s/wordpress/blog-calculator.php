<?php
/**
 * Plugin Name: Blog calculators (managed in deploy/k3s, read-only mount)
 * Description: Puts the loan repayment and housing subscription score calculators on their pages. WordPress strips form controls and scripts from a page body, so page-<slug>.html holds the explanation and this plugin adds the tool above it. The calculators also work with the data blocks of blog-opendata.php on the same page: a pressed rate fills the loan form and the score is compared with recent winning scores. Styles live in blog-magazine.css.
 */

// Page slug (wp-setup.sh creates the pages) => the calculator it shows.
const BLOG_CALCULATORS = ['loan-calculator' => 'loan', 'housing-subscription-score' => 'score'];

// Priority 20: after wpautop and wptexturize (10), which would rewrite the form markup and the script.
add_filter('the_content', function ($content) {
	if (!is_page() || !in_the_loop() || !is_main_query()) {
		return $content;
	}
	$kind = BLOG_CALCULATORS[(string) get_post_field('post_name', get_queried_object_id())] ?? null;
	return $kind === null ? $content : blog_calculator($kind, $content) . $content;
}, 20);

function blog_calculator_options(array $options): string {
	$html = '';
	foreach ($options as [$value, $label]) {
		$html .= sprintf('<option value="%s">%s</option>', esc_attr((string) $value), esc_html($label));
	}
	return $html;
}

// Points of the subscription score (가점제, 84 in total): 2 per year without a home up to 32,
// 5 per dependant from 5 up to 35, the account's age from 1 up to 17. A spouse's account adds up
// to 3 within those 17 (since 2024-03-25).
function blog_calculator(string $kind, string $content = ''): string {
	$bridge = '';
	if ($kind === 'loan') {
		$bridge = '<section class="bm-plan-bridge" hidden aria-labelledby="bm-plan-price">'
			. '<h2 id="bm-plan-price"></h2><p>이 주택형의 최고 공급금액에서 분양 대금에 쓸 자기자금을 뺀 금액을 계산합니다. 옵션 비용과 세금은 별도입니다.</p>'
			. '<label>자기자금(만원)<input type="number" inputmode="numeric" min="0" step="1" required autocomplete="off" aria-describedby="bm-plan-status"></label>'
			. '<button type="button">차액을 대출 금액에 적용</button> <a href="/loan-calculator/">대출 금액 직접 입력</a>'
			. '<p id="bm-plan-status" role="status"></p></section>';
		$links = [];
		foreach (['loan-didimdol' => '디딤돌 금리 보기', 'loan-jeonse' => '은행별 전세금리 보기'] as $id => $label) {
			if (str_contains($content, 'id="' . $id . '"')) {
				$links[] = sprintf('<a href="#%s">%s</a>', esc_attr($id), esc_html($label));
			}
		}
		$rates = $links ? '<nav class="bm-loan-rates" aria-label="대출 금리표 바로가기">' . implode(' ', $links) . '</nav>' : '';
		$form = '<form class="bm-calc" data-calc="loan" novalidate>' . $rates . '<div class="bm-calc__fields">'
			. '<label>대출 금액(만원)<input name="amount" type="number" inputmode="numeric" min="1" step="1" value="30000" required aria-describedby="bm-loan-amount-error"><span id="bm-loan-amount-error" data-error="amount" hidden></span></label>'
			. '<label>연 이자율(%)<input name="rate" type="number" inputmode="decimal" min="0" max="30" step="0.01" value="4.5" required aria-describedby="bm-loan-rate-error"><span id="bm-loan-rate-error" data-error="rate" hidden></span></label>'
			. '<label>대출 기간(년)<input name="years" type="number" inputmode="numeric" min="1" max="50" step="1" value="30" required aria-describedby="bm-loan-years-error"><span id="bm-loan-years-error" data-error="years" hidden></span></label>'
			. '<label>상환 방식<select name="method">' . blog_calculator_options([['annuity', '원리금균등'], ['principal', '원금균등'], ['bullet', '만기일시']]) . '</select></label>'
			. '</div><div class="bm-calc__result" role="group" tabindex="-1"><p data-out="conditions"></p><dl>'
			. '<div><dt>월 상환액</dt><dd data-out="monthly">-</dd></div>'
			. '<div><dt>총 이자</dt><dd data-out="interest">-</dd></div>'
			. '<div><dt>총 상환액</dt><dd data-out="total">-</dd></div>'
			. '</dl><p data-out="scenario"></p></div><span class="screen-reader-text" role="status"></span><div class="bm-calc__tables" data-out="tables" hidden>'
			. '<table><caption>같은 조건의 상환 방식 비교</caption><thead><tr><th scope="col">상환 방식</th><th scope="col">첫 달 상환액</th><th scope="col">마지막 달 상환액</th><th scope="col">총 이자</th></tr></thead><tbody data-out="comparison"></tbody></table>'
			. '<p>실제 선택할 수 있는 상환 방식은 대출 상품에 따라 다릅니다.</p>'
			. '<details data-out="details"><summary data-out="schedule-label">연차별 상환 내역</summary>'
			. '<table><caption>연차별 상환 내역</caption><thead><tr><th scope="col">연차</th><th scope="col">갚은 원금</th><th scope="col">낸 이자</th><th scope="col">남은 원금</th></tr></thead><tbody data-out="schedule"></tbody></table></details>'
			. '<button type="button" data-print-loan>결과 인쇄</button></div></form>';
	} else {
		$homeless = [[0, '주택 소유 또는 만 30세 미만 미혼 (0점)'], [2, '1년 미만 (2점)']];
		$account = [[1, '6개월 미만 (1점)'], [2, '6개월 이상 1년 미만 (2점)']];
		for ($year = 1; $year < 15; $year++) {
			$homeless[] = [2 * $year + 2, sprintf('%d년 이상 %d년 미만 (%d점)', $year, $year + 1, 2 * $year + 2)];
			$account[] = [$year + 2, sprintf('%d년 이상 %d년 미만 (%d점)', $year, $year + 1, $year + 2)];
		}
		$homeless[] = [32, '15년 이상 (32점)'];
		$account[] = [17, '15년 이상 (17점)'];
		$family = [];
		for ($people = 0; $people <= 6; $people++) {
			$family[] = [5 * $people + 5, sprintf('%d명%s (%d점)', $people, $people === 6 ? ' 이상' : '', 5 * $people + 5)];
		}
		$spouse = [[0, '없음 (0점)'], [1, '1년 미만 (1점)'], [2, '1년 이상 2년 미만 (2점)'], [3, '2년 이상 (3점)']];
		$form = '<form class="bm-calc" data-calc="score" novalidate><div class="bm-calc__fields">'
			. '<label>무주택 기간 (필수)<select name="homeless" required><option value="">선택해 주세요</option>' . blog_calculator_options($homeless) . '</select></label>'
			. '<label>부양가족 수 (필수)<select name="family" required><option value="">선택해 주세요</option>' . blog_calculator_options($family) . '</select></label>'
			. '<label>청약통장 가입 기간 (필수)<select name="account" required><option value="">선택해 주세요</option>' . blog_calculator_options($account) . '</select></label>'
			. '<label>배우자 청약통장 가입 기간 (선택)<select name="spouse" aria-describedby="bm-spouse-help">' . blog_calculator_options($spouse) . '</select><small id="bm-spouse-help">배우자의 실제 가입 기간을 선택하세요. 절반을 인정해 최대 3점을 더하며, 본인과 합쳐 최대 17점입니다.</small></label>'
			. '</div><div class="bm-calc__result" aria-live="polite"><p data-out="conditions"></p><dl>'
			. '<div><dt>총점(84점 만점)</dt><dd data-out="total">-</dd></div>'
			. '<div><dt>무주택 기간(32점)</dt><dd data-out="homeless">-</dd></div>'
			. '<div><dt>부양가족(35점)</dt><dd data-out="family">-</dd></div>'
			. '<div><dt>청약통장(17점)</dt><dd data-out="account">-</dd></div>'
			. '</dl></div></form>';
	}
	$fallback = $kind === 'loan'
		? '<style>.bm-calc[data-calc="loan"] { display: none; }</style><p>자바스크립트가 꺼져 있습니다. 아래 금리표에서 연 이자율을 확인한 뒤 <a href="#loan-manual">월 상환액을 직접 계산하는 방법</a>을 따라 해 보세요.</p>'
		: '<p>계산기는 자바스크립트를 켜야 동작합니다. 아래 표로 직접 계산할 수 있습니다.</p>';
	return $bridge . $form . '<noscript>' . $fallback . '</noscript><script>' . BLOG_CALCULATOR_JS . '</script>';
}

const BLOG_CALCULATOR_JS = <<<'JS'
(() => {
	const won = (value) => `${Math.round(value).toLocaleString("ko-KR")}원`;
	function repayment(amount, rate, months, method) {
		const logGrowth = Math.log1p(rate);
		const discountedTerm = -Math.expm1(-months * logGrowth);
		const years = [];
		let balance = amount;
		let interestPaid = 0;
		let first = 0;
		let last = 0;
		for (let month = 1; month <= months; month++) {
			const interest = balance * rate;
			const remaining = months - month;
			// Value the remaining instalments directly so rounding errors cannot compound over 50 years.
			let nextBalance;
			if (method === "bullet") nextBalance = remaining > 0 ? amount : 0;
			else if (method === "annuity" && rate > 0) nextBalance = amount * (-Math.expm1(-remaining * logGrowth) / discountedTerm);
			else nextBalance = amount * (remaining / months);
			const principal = balance - nextBalance;
			last = principal + interest;
			if (month === 1) first = last;
			balance = nextBalance;
			interestPaid += interest;
			const year = Math.floor((month - 1) / 12);
			years[year] ??= { principal: 0, interest: 0, balance: 0 };
			years[year].principal += principal;
			years[year].interest += interest;
			years[year].balance = balance;
		}
		return { first, last, interestPaid, years };
	}
	function repaymentRow(label, amounts) {
		const row = document.createElement("tr");
		const heading = row.appendChild(document.createElement("th"));
		heading.scope = "row";
		heading.textContent = label;
		for (const amount of amounts) row.appendChild(document.createElement("td")).textContent = won(amount);
		return row;
	}
	function printLoan(form, result) {
		const tables = form.querySelector('[data-out="tables"]');
		if (form.hidden || tables.hidden) return;
		const sheet = document.createElement("article");
		sheet.className = "bm-loan-print";
		sheet.hidden = true;
		sheet.appendChild(document.createElement("h1")).textContent = "대출 상환 계산 결과";
		sheet.appendChild(document.createElement("p")).textContent = `대출 원금 ${won(form.elements.amount.valueAsNumber * 10000)}`;
		sheet.appendChild(document.createElement("p")).textContent = result.getAttribute("aria-label");
		sheet.append(tables.querySelector("table").cloneNode(true));
		sheet.appendChild(document.createElement("p")).textContent = "같은 금리가 만기까지 유지된다고 가정한 추정액입니다. 실제 상환액은 우대금리, 납입일, 수수료에 따라 달라질 수 있습니다.";
		document.body.append(sheet);
		window.addEventListener("afterprint", () => sheet.remove(), { once: true });
		window.print();
	}
	function scoreComparison(table) {
		const rows = Array.from(table.querySelectorAll("tbody tr"), (row) => {
			const cell = row.cells[1];
			const plans = cell ? [...cell.querySelectorAll("span[data-cutoff][data-plan]")].filter((plan) =>
				plan.dataset.plan.trim() && Number.isFinite(Number(plan.dataset.cutoff)) && Number(plan.dataset.cutoff) > 0
			) : [];
			const summary = document.createElement("small");
			summary.className = "bm-calc__plans";
			return { row, cell, plans, original: cell ? [...cell.childNodes] : [], summary };
		});
		const comparablePlans = rows.reduce((count, { plans }) => count + plans.length, 0);
		if (comparablePlans === 0) return null;
		const label = document.createElement("label");
		label.className = "bm-calc__filter";
		const checkbox = document.createElement("input");
		checkbox.type = "checkbox";
		label.append(checkbox, "내 가점이 지난 최저 당첨 가점 이상인 주택형만 보기");
		const status = document.createElement("p");
		status.className = "bm-calc__match";
		status.setAttribute("role", "status");
		table.before(label, status);
		let score = null;
		function render(total) {
			score = total;
			checkbox.disabled = total === null;
			if (checkbox.disabled) checkbox.checked = false;
			const filtered = checkbox.checked;
			const wasFiltered = table.classList.contains("is-filtered");
			table.classList.toggle("is-filtered", filtered);
			let complexes = 0;
			let planCount = 0;
			for (const { row, cell, plans, original, summary } of rows) {
				const reached = plans.filter((plan) =>
					plan.classList.toggle("is-reached", total !== null && total >= Number(plan.dataset.cutoff))
				);
				row.hidden = filtered && reached.length === 0;
				if (!plans.length) continue;
				if (reached.length) complexes++;
				planCount += reached.length;
				summary.remove();
				if (filtered) {
					// Stored blocks can mix named plans, plain text and separators in the same cell.
					cell.replaceChildren(...reached.flatMap((plan, index) =>
						index ? [", ", plan.cloneNode(true)] : [plan.cloneNode(true)]
					));
				} else {
					if (wasFiltered) cell.replaceChildren(...original);
					if (total !== null) {
						summary.textContent = `${plans.length}개 주택형 중 ${reached.length}개${reached.length ? ` · ${reached.map((plan) => plan.dataset.plan).join(", ")}` : ""}`;
						cell.append(summary);
					}
				}
			}
			table.hidden = filtered && complexes === 0;
			const counts = `${complexes}개 단지 · ${planCount}개 주택형`;
			if (total === null) status.textContent = "필수 항목 세 가지를 선택하면 지난 당첨 가점과 비교할 수 있습니다.";
			else if (table.hidden) status.textContent = `최근 한 달 공개 결과 중 해당 주택형이 없습니다. (${counts})`;
			else if (filtered) status.textContent = `지난 최저 당첨 가점이 내 가점 ${total}점 이하인 ${counts}만 표시합니다.`;
			else status.textContent = `비교 가능한 ${comparablePlans}개 주택형 중 지난 최저 당첨 가점이 내 가점 ${total}점 이하인 곳은 ${counts}입니다.`;
		}
		function revealTarget() {
			if (!checkbox.checked) return;
			// During history navigation, :target can still be the row we just left.
			requestAnimationFrame(() => {
				const target = table.querySelector("tbody tr:target");
				if (!checkbox.checked || !target || !(target.hidden || table.hidden)) return;
				checkbox.checked = false;
				render(score);
				target.scrollIntoView();
			});
		}
		checkbox.addEventListener("change", () => render(score));
		window.addEventListener("hashchange", revealTarget);
		window.addEventListener("popstate", revealTarget);
		window.addEventListener("pageshow", revealTarget);
		return render;
	}
	function bindPlanPrice(form, run) {
		const bridge = document.querySelector(".bm-plan-bridge");
		const funds = bridge.querySelector("input");
		const status = bridge.querySelector('[role="status"]');
		let price = null;
		function syncPrice() {
			const match = /^#plan-price=([1-9]\d*)$/.exec(location.hash);
			let next = match ? Number(match[1]) : null;
			if (location.hash === "#loan-didimdol" || location.hash === "#loan-jeonse") {
				// A rate-table entry remembers only its public plan price for Back and Forward.
				if (!Object.hasOwn(history.state ?? {}, "blogPlanPrice")) {
					history.replaceState({ ...history.state, blogPlanPrice: price }, "");
				}
				next = history.state.blogPlanPrice;
			}
			if (!Number.isSafeInteger(next) || next <= 0 || !Number.isSafeInteger(next * 10000)) next = null;
			if (price === next) return;
			price = next;
			funds.value = "";
			funds.removeAttribute("aria-invalid");
			status.textContent = "";
			form.elements.amount.value = form.elements.amount.defaultValue;
			bridge.hidden = price === null;
			form.hidden = price !== null;
			document.getElementById("bm-plan-price").textContent = price === null ? "" : `선택한 주택형 최고 분양가 ${price.toLocaleString("ko-KR")}만원`;
			run();
		}
		window.addEventListener("hashchange", syncPrice);
		window.addEventListener("popstate", syncPrice);
		window.addEventListener("pageshow", syncPrice);
		syncPrice();
		form.elements.amount.addEventListener("input", () => { status.textContent = ""; });
		funds.addEventListener("input", () => {
			form.hidden = true;
			status.textContent = "";
			funds.removeAttribute("aria-invalid");
		});
		bridge.querySelector("button").addEventListener("click", () => {
			if (!funds.validity.valid || !Number.isSafeInteger(funds.valueAsNumber)) {
				status.textContent = "자기자금을 0만원 이상의 정수로 입력해 주세요.";
				funds.setAttribute("aria-invalid", "true");
				funds.focus();
				return;
			}
			const remainder = Math.max(0, price - funds.valueAsNumber);
			form.hidden = remainder === 0;
			if (!remainder) {
				status.textContent = "자기자금으로 이 분양가를 충당할 수 있습니다. 남은 분양 대금은 0원입니다.";
				return;
			}
			form.elements.amount.value = String(remainder);
			run();
			status.textContent = `차액 ${remainder.toLocaleString("ko-KR")}만원을 대출 금액에 적용했습니다.`;
			form.elements.amount.focus();
		});
	}
	const calculators = {
		loan(form, out) {
			const guidance = {
				amount: "대출 금액을 1만원 이상의 정수로 입력해 주세요.",
				rate: "연 이자율을 0~30% 범위에서 소수 둘째 자리까지 입력해 주세요. 무이자는 0을 입력하세요.",
				years: "대출 기간을 1~50년 범위의 정수로 입력해 주세요.",
			};
			let valid = true;
			for (const [name, message] of Object.entries(guidance)) {
				const input = form.elements[name];
				const invalid = input.value.trim() === "" || !input.validity.valid;
				const error = form.querySelector(`[data-error="${name}"]`);
				input.setAttribute("aria-invalid", String(invalid));
				error.textContent = invalid ? message : "";
				error.hidden = !invalid;
				if (invalid) valid = false;
			}
			const field = (name) => Number(form.elements[name].value);
			const amount = field("amount") * 10000;
			const rate = field("rate") / 1200;
			const months = Math.round(field("years") * 12);
			if (!valid || !Number.isFinite(amount) || !(amount > 0) || !(rate >= 0) || !(months >= 1) || months > 600) {
				out("conditions").textContent = "입력값을 확인해 주세요. 올바른 값을 입력하면 계산 결과가 표시됩니다.";
				for (const name of ["monthly", "interest", "total"]) out(name).textContent = "-";
				out("scenario").textContent = "";
				out("tables").hidden = true;
				out("details").open = false;
				out("schedule-label").textContent = "연차별 상환 내역";
				out("comparison").replaceChildren();
				out("schedule").replaceChildren();
				return out("conditions").textContent;
			}
			const methods = form.elements.method;
			const results = Array.from(methods.options, (option) => repayment(amount, rate, months, option.value));
			const { first, last, interestPaid, years } = results[methods.selectedIndex];
			const selectedLabel = methods.selectedOptions[0].textContent;
			out("conditions").textContent = `적용 조건: ${form.dataset.rateSource || "직접 입력"} · 연 ${field("rate")}% · ${field("years")}년 · ${selectedLabel}`;
			const higherRate = (Math.round(field("rate") * 100) + 50) / 100;
			if (higherRate <= 30) {
				const higher = repayment(amount, higherRate / 1200, months, methods.value);
				out("scenario").textContent = `같은 ${selectedLabel} 방식에서 금리가 0.5%p 높다면 (연 ${higherRate}%): 첫 달 상환액 ${won(higher.first)} (+${won(higher.first - first)}), 총 이자 ${won(higher.interestPaid)} (+${won(higher.interestPaid - interestPaid)}).`;
			} else {
				out("scenario").textContent = "금리가 0.5%p 높아지면 계산 범위(연 30% 이하)를 벗어납니다.";
			}
			out("monthly").textContent =
				methods.value === "annuity"
					? won(first)
					: methods.value === "principal"
						? `첫 달 ${won(first)}, 마지막 달 ${won(last)}`
						: `매달 이자 ${won(first)}, 만기 달 원금과 이자 ${won(last)}`;
			out("interest").textContent = won(interestPaid);
			out("total").textContent = won(amount + interestPaid);
			out("comparison").replaceChildren(...results.map((result, index) =>
				repaymentRow(methods.options[index].textContent, [result.first, result.last, result.interestPaid])
			));
			out("schedule-label").textContent = `${selectedLabel} 연차별 상환 내역 (${years.length}년)`;
			out("schedule").replaceChildren(
				...years.map((year, index) => repaymentRow(`${index + 1}년차`, [year.principal, year.interest, year.balance])),
			);
			out("tables").hidden = false;
			return `${out("conditions").textContent}. 첫 달 상환액 ${won(first)}. 총 이자 ${out("interest").textContent}, 총 상환액 ${out("total").textContent}.`;
		},
		score(form, out) {
			const complete = ["homeless", "family", "account"].every((name) => form.elements[name].value !== "");
			out("conditions").textContent = complete ? "" : "필수 항목 세 가지를 모두 선택하면 총점과 주택형별 비교 결과가 표시됩니다.";
			if (!complete) {
				for (const name of ["homeless", "family", "account", "total"]) out(name).textContent = "-";
				return null;
			}
			const field = (name) => Number(form.elements[name].value);
			const account = Math.min(17, field("account") + field("spouse"));
			const total = field("homeless") + field("family") + account;
			out("homeless").textContent = `${field("homeless")}점`;
			out("family").textContent = `${field("family")}점`;
			out("account").textContent = `${account}점`;
			out("total").textContent = `${total}점`;
			return total;
		},
	};
	for (const form of document.querySelectorAll("form.bm-calc")) {
		const comparisons = [];
		const result = form.querySelector(".bm-calc__result");
		const run = (announce = false) => {
			const value = calculators[form.dataset.calc](form, (name) => form.querySelector(`[data-out="${name}"]`));
			if (form.dataset.calc === "loan") {
				result.setAttribute("aria-label", value);
				form.querySelector('[role="status"]').textContent = announce ? value : "";
			} else {
				for (const compare of comparisons) compare(value);
			}
		};
		form.addEventListener("input", (event) => {
			if (["rate", "years", "method"].includes(event.target.name)) delete form.dataset.rateSource;
			run(true);
		});
		form.addEventListener("submit", (event) => event.preventDefault());
		// The data blocks come after this script in the page; the score comparison needs them parsed.
		document.addEventListener("DOMContentLoaded", () => {
			if (form.dataset.calc === "score") {
				for (const table of document.querySelectorAll("table.bm-cutoffs")) {
					const compare = scoreComparison(table);
					if (compare) comparisons.push(compare);
				}
			}
			run();
		});
		if (form.dataset.calc === "loan") {
			bindPlanPrice(form, run);
			form.querySelector("[data-print-loan]").addEventListener("click", () => {
				run();
				printLoan(form, result);
			});
			// A rate in a data block fills the form when it is pressed.
			document.addEventListener("click", (event) => {
				const button = event.target instanceof Element ? event.target.closest("button[data-rate]") : null;
				if (!button) return;
				form.dataset.rateSource = button.dataset.rateSource || "공시 금리표";
				for (const name of ["rate", "years", "method"]) {
					if (button.dataset[name]) form.elements[name].value = button.dataset[name];
				}
				// Didimdol rates omit a method: keep an amortizing choice, but reset a prior jeonse bullet loan.
				if (!button.dataset.method && form.elements.method.value === "bullet") {
					form.elements.method.value = "annuity";
				}
				run();
				const target = form.hidden
					? document.querySelector(".bm-plan-bridge input")
					: form.querySelector('input[aria-invalid="true"]') || result;
				target.focus();
			});
		}
		run();
	}
})();
JS;
