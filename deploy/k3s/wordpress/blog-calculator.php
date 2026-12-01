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
	if ($kind === 'loan') {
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
			. '</div><div class="bm-calc__result" aria-live="polite"><p data-out="conditions"></p><dl>'
			. '<div><dt>월 상환액</dt><dd data-out="monthly">-</dd></div>'
			. '<div><dt>총 이자</dt><dd data-out="interest">-</dd></div>'
			. '<div><dt>총 상환액</dt><dd data-out="total">-</dd></div>'
			. '</dl></div><div class="bm-calc__tables" data-out="tables" hidden>'
			. '<table><caption>같은 조건의 상환 방식 비교</caption><thead><tr><th scope="col">상환 방식</th><th scope="col">첫 달 상환액</th><th scope="col">마지막 달 상환액</th><th scope="col">총 이자</th></tr></thead><tbody data-out="comparison"></tbody></table>'
			. '<p>실제 선택할 수 있는 상환 방식은 대출 상품에 따라 다릅니다.</p>'
			. '<details data-out="details"><summary data-out="schedule-label">연차별 상환 내역</summary>'
			. '<table><caption>연차별 상환 내역</caption><thead><tr><th scope="col">연차</th><th scope="col">갚은 원금</th><th scope="col">낸 이자</th><th scope="col">남은 원금</th></tr></thead><tbody data-out="schedule"></tbody></table></details></div></form>';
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
			. '<label>배우자 청약통장 가입 기간 (선택)<select name="spouse">' . blog_calculator_options($spouse) . '</select></label>'
			. '</div><div class="bm-calc__result" aria-live="polite"><p data-out="conditions"></p><dl>'
			. '<div><dt>총점(84점 만점)</dt><dd data-out="total">-</dd></div>'
			. '<div><dt>무주택 기간(32점)</dt><dd data-out="homeless">-</dd></div>'
			. '<div><dt>부양가족(35점)</dt><dd data-out="family">-</dd></div>'
			. '<div><dt>청약통장(17점)</dt><dd data-out="account">-</dd></div>'
			. '</dl></div></form>';
	}
	return $form . '<noscript><p>계산기는 자바스크립트를 켜야 동작합니다. 아래 표로 직접 계산할 수 있습니다.</p></noscript><script>' . BLOG_CALCULATOR_JS . '</script>';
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
				out("tables").hidden = true;
				out("details").open = false;
				out("schedule-label").textContent = "연차별 상환 내역";
				out("comparison").replaceChildren();
				out("schedule").replaceChildren();
				return;
			}
			const methods = form.elements.method;
			const results = Array.from(methods.options, (option) => repayment(amount, rate, months, option.value));
			const { first, last, interestPaid, years } = results[methods.selectedIndex];
			const selectedLabel = methods.selectedOptions[0].textContent;
			out("conditions").textContent = `적용 조건: 연 ${field("rate")}% · ${field("years")}년 · ${selectedLabel}`;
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
		},
		score(form, out) {
			const complete = ["homeless", "family", "account"].every((name) => form.elements[name].value !== "");
			for (const table of document.querySelectorAll("table.bm-cutoffs")) {
				for (const match of table.querySelectorAll(".is-reached")) match.classList.remove("is-reached");
				for (const summary of table.querySelectorAll(".bm-calc__plans")) summary.remove();
				if (table.previousElementSibling?.matches(".bm-calc__match")) table.previousElementSibling.remove();
			}
			out("conditions").textContent = complete ? "" : "필수 항목 세 가지를 모두 선택하면 총점과 주택형별 비교 결과가 표시됩니다.";
			if (!complete) {
				for (const name of ["homeless", "family", "account", "total"]) out(name).textContent = "-";
				return;
			}
			const field = (name) => Number(form.elements[name].value);
			const account = Math.min(17, field("account") + field("spouse"));
			const total = field("homeless") + field("family") + account;
			out("homeless").textContent = `${field("homeless")}점`;
			out("family").textContent = `${field("family")}점`;
			out("account").textContent = `${account}점`;
			out("total").textContent = `${total}점`;
			// Only individually identified housing plans can be compared; older rows remain historical data.
			for (const table of document.querySelectorAll("table.bm-cutoffs")) {
				let planCount = 0;
				let reachedCount = 0;
				for (const row of table.querySelectorAll("tbody tr")) {
					const plans = [...row.querySelectorAll("span[data-cutoff][data-plan]")];
					if (plans.length === 0) continue;
					const reached = plans.filter((plan) => plan.classList.toggle("is-reached", total >= Number(plan.dataset.cutoff)));
					planCount += plans.length;
					reachedCount += reached.length;
					const summary = document.createElement("small");
					summary.className = "bm-calc__plans";
					summary.textContent = `${plans.length}개 주택형 중 ${reached.length}개${reached.length ? ` · ${reached.map((plan) => plan.dataset.plan).join(", ")}` : ""}`;
					plans[0].parentElement.appendChild(summary);
				}
				if (planCount === 0) continue;
				const note = document.createElement("p");
				note.className = "bm-calc__match";
				note.setAttribute("aria-live", "polite");
				note.textContent = `내 가점 ${total}점은 비교 가능한 ${planCount}개 주택형 중 ${reachedCount}개의 최저 당첨 가점 이상입니다.`;
				table.before(note);
			}
		},
	};
	for (const form of document.querySelectorAll("form.bm-calc")) {
		const run = () => calculators[form.dataset.calc](form, (name) => form.querySelector(`[data-out="${name}"]`));
		form.addEventListener("input", run);
		form.addEventListener("submit", (event) => event.preventDefault());
		// The data blocks come after this script in the page; the score comparison needs them parsed.
		document.addEventListener("DOMContentLoaded", run);
		if (form.dataset.calc === "loan") {
			// A rate in a data block fills the form when it is pressed.
			document.addEventListener("click", (event) => {
				const button = event.target instanceof Element ? event.target.closest("button[data-rate]") : null;
				if (!button) return;
				for (const name of ["rate", "years", "method"]) {
					if (button.dataset[name]) form.elements[name].value = button.dataset[name];
				}
				// Didimdol rates omit a method: keep an amortizing choice, but reset a prior jeonse bullet loan.
				if (!button.dataset.method && form.elements.method.value === "bullet") {
					form.elements.method.value = "annuity";
				}
				run();
				form.scrollIntoView({ block: "start" });
			});
		}
		run();
	}
})();
JS;
