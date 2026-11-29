/* global Buffer */
async (page, options = {}) => {
  const context = await page.context().browser().newContext({viewport: {width: 390, height: 844}});
  page = await context.newPage();
  const root = options.url || 'http://127.0.0.1:4194/';
  const passed = []; const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const check = (condition, message) => { if (!condition) throw new Error(message); };
  const ready = () => page.waitForFunction(() => user && deckLoaded && !busy && !failedOperation);
  const password = 'synthetic lesson test password';
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const register = async suffix => {
    await page.locator('[data-account-mode]').click();
    await page.locator('#account-email').fill(`lesson-${suffix}-${unique}@example.test`);
    await page.locator('#account-password').fill(password);
    await page.locator('#account-form button[type=submit]').click();
    await ready();
  };
  const summary = () => page.evaluate(async () => (await (await fetch(`/api/training?deckId=${encodeURIComponent(deck.id)}&format=compact`)).json()).review);
  const state = () => page.evaluate(() => JSON.parse(JSON.stringify({attempt, questions, answers, position, selected})));
  const answer = async correct => {
    const id = await page.evaluate(correct => {
      const question = questions[position];
      return correct ? question.word.id : question.options.find(option => option.id !== question.word.id).id;
    }, correct);
    await page.locator(`[data-answer="${id}"]`).click();
    await page.locator('#continue').waitFor(); await ready();
  };
  const advance = async () => { await page.locator('#continue').click(); await ready(); };
  try {
    await page.goto(root);
    await page.locator('#account-form').waitFor();
    await register('first');
    check(await page.locator('[data-start=lesson]').count() === 1, 'Study has no default short lesson action');
    check((await summary()).new === 10, 'Fresh learner does not have ten new Greek words');
    check(await page.locator('[data-start=all]').count() === 1, 'Optional full practice disappeared');
    for (const viewport of [{width: 320, height: 568}, {width: 390, height: 844}, {width: 768, height: 844}, {width: 1280, height: 900}]) {
      await page.setViewportSize(viewport);
      for (const direction of ['ltr', 'rtl']) {
        await page.evaluate(direction => { document.documentElement.dir = direction; }, direction);
        check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `Lesson Study overflows at ${viewport.width}/${direction}`);
        const studyActions = await page.evaluate(() => {
          const lesson = document.querySelector('[data-start=lesson]').getBoundingClientRect();
          const practice = document.querySelector('[data-start=all]').getBoundingClientRect();
          return Math.max(practice.top - lesson.bottom, practice.left - lesson.right, lesson.left - practice.right);
        });
        check(studyActions >= 6, 'Study actions touch when they wrap or share a row');
        if (viewport.width < 780) {
          const widths = await page.locator('.nav button').evaluateAll(buttons => buttons.map(button => button.getBoundingClientRect().width));
          check(Math.max(...widths) - Math.min(...widths) < 1, 'Mobile navigation targets are uneven');
        }
      }
    }
    await page.evaluate(() => { document.documentElement.dir = 'ltr'; });
    await page.setViewportSize({width: 390, height: 844});
    passed.push('Study offers automatic lessons and full practice with four-size/RTL layout');

    await page.locator('[data-start=lesson]').click(); await ready();
    check((await state()).attempt.mode === 'lesson' && (await state()).questions.length === 10, 'Lesson mode/count mismatch');
    await answer(false);
    const first = await state(); const initialReview = await summary();
    check(initialReview.new === 9 && initialReview.due === 0, 'First saved answer did not schedule exactly one word');
    await page.locator('[data-screen=study]').click(); await ready();
    check(await page.evaluate(() => document.activeElement.tagName === 'H1'), 'Leaving a lesson lost Study heading focus');
    await page.locator('[data-screen=settings]').click();
    await page.locator('[data-screen=study]').click(); await ready();
    check(await page.evaluate(() => document.activeElement.tagName === 'H1'), 'Study navigation lost heading focus');
    await page.reload(); await ready();
    check((await page.locator('[data-resume]').innerText()).includes('lesson'), 'Saved lesson resume is not identified');
    await page.locator('[data-resume]').click();
    check(JSON.stringify(await state()) === JSON.stringify(first), 'Lesson feedback/questions changed after reload');
    passed.push('first-answer review state and exact lesson feedback survive reload and resume');

    await advance();
    const beforeFailure = await state();
    await page.route('**/api/training/*/answer*', route => route.abort(), {times: 1});
    const id = await page.evaluate(() => questions[position].word.id);
    await page.locator(`[data-answer="${id}"]`).click();
    await page.locator('[data-retry]').waitFor();
    check(JSON.stringify(await state()) === JSON.stringify(beforeFailure) && (await summary()).new === 9, 'Failed lesson save changed answer/schedule');
    await page.locator('[data-retry]').click(); await page.locator('#continue').waitFor(); await ready();
    check((await summary()).new === 8, 'Retried lesson answer did not schedule one word');
    await advance();
    await page.route('**/api/training/*/answer*', async route => { const response = await route.fetch(); check(response.ok(), 'Lost-response lesson fixture failed'); await route.abort(); }, {times: 1});
    const lostId = await page.evaluate(() => questions[position].word.id);
    await page.locator(`[data-answer="${lostId}"]`).click(); await page.locator('[data-retry]').waitFor();
    const lost = await summary();
    await page.locator('[data-retry]').click(); await page.locator('#continue').waitFor(); await ready();
    const replay = await summary();
    check(lost.new === 7 && replay.new === 7 && lost.nextDue === replay.nextDue, 'Receipt replay changed lesson review dates');
    passed.push('failed saves preserve schedules; lost committed responses replay without duplicate review');

    await advance();
    while ((await state()).attempt.status !== 'completed') { await answer(true); await advance(); }
    check((await page.locator('h1').innerText()).includes('Lesson complete'), 'Completed lesson is not identified');
    const completed = await summary();
    check(completed.new === 0 && completed.due === 0 && completed.nextDue > completed.asOf, 'Completed lesson summary is wrong');
    await page.locator('[data-start=mistakes]').click(); await ready();
    check((await state()).attempt.mode !== 'lesson' && (await state()).questions.length === 1, 'Missed-word retry must remain ordinary practice');
    check(await page.locator('[data-answer]').count() === 4, 'One-word retry lost full-set choices');
    await answer(true); await advance();
    check((await summary()).nextDue === completed.nextDue, 'Immediate missed-word retry promoted review dates');
    await page.locator('[data-screen=study]').click(); await ready();
    check(await page.locator('[data-start=lesson]').count() === 0, 'Lesson offered when no words are due/new');
    check((await page.locator('.hero').innerText()).includes('up to date'), 'No-due Study lacks honest review status');
    check(await page.getByText(/^Recall is up to date.*Next review:/).count() === 1, 'Recall hides its next due time on a multiple-choice set');
    check(await page.locator('[data-start=all]').count() === 1, 'No-due Study lost optional practice');
    passed.push('lesson completion and missed-word retry preserve future dates and show no-due status');

    for (const selector of ['[data-start=all]', '[data-logout]', 'h1']) {
      let refreshes = 0;
      await page.route('**/api/training?*', async route => {
        refreshes++;
        const response = await route.fetch(); const body = await response.json();
        if (refreshes === 1) body.review.nextDue = body.review.asOf + 100;
        await route.fulfill({response, json: body});
      });
      await page.reload(); await ready();
      if (selector === 'h1') await page.locator(selector).evaluate(element => { element.tabIndex = -1; });
      await page.locator(selector).focus();
      await page.waitForTimeout(1400); await ready();
      check(refreshes >= 2, 'Study did not refresh its server summary at the next due time');
      check(await page.locator(selector).evaluate(element => document.activeElement === element), `Automatic Study refresh lost focus from ${selector}`);
      await page.unroute('**/api/training?*');
    }
    passed.push('visible Study refreshes the authoritative summary when its next due time arrives');

    await page.locator('[data-logout]').click(); await page.locator('#account-form').waitFor();
    await register('second');
    check((await summary()).new === 10, 'First learner scheduling leaked to another account');
    await page.locator('[data-start=lesson]').click(); await ready();
    const other = await context.newPage(); await other.goto(root); await other.waitForFunction(() => user && deckLoaded && !busy);
    await other.locator('[data-resume]').click();
    const otherId = await other.evaluate(() => questions[position].word.id);
    await other.locator(`[data-answer="${otherId}"]`).click(); await other.locator('#continue').waitFor();
    const staleId = await page.evaluate(() => questions[position].word.id);
    await page.locator(`[data-answer="${staleId}"]`).click(); await page.locator('[data-reload]').waitFor();
    check((await state()).answers.length === 0, 'Stale lesson tab accepted conflicting feedback');
    await page.locator('[data-reload]').click(); await ready();
    check((await summary()).new === 9, 'Stale lesson write changed the schedule twice');
    await other.close();
    passed.push('learner schedules are independent and stale tabs reload the single accepted answer');
    const recallPost = async (path, data) => {
      const response = await context.request.post(new URL(path, root).href, {data, headers: {Origin: new URL(root).origin}});
      check(response.ok(), `Could not prepare single-word recall fixture: ${response.status()}`);
      return response.json();
    };
    const created = await recallPost('/api/authoring/decks', {requestId: unique + '-recall-deck', title: 'Single recall word', termLang: 'el', meaningLang: 'en', termDir: 'ltr', meaningDir: 'ltr'});
    await page.reload(); await ready();
    await page.locator('[data-screen=settings]').click();
    await page.locator(`[name="learning-set"][value="${created.deck.id}"]`).check(); await ready();
    await page.locator('[data-screen=study]').click(); await ready();
    check(await page.getByText('Add a word to start a recall lesson.').count() === 1, 'Empty set has no recall state');
    await page.getByRole('button', {name: 'Vocabulary', exact: true}).click();
    await page.locator('[data-add-word]').click();
    await page.locator('#add-word-form [name=term]').fill('βιβλίο');
    await page.locator('#add-word-form [name=meaning]').fill('book');
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aPa8AAAAASUVORK5CYII=', 'base64');
    await page.locator('#word-image-file').setInputFiles({name: 'book.png', mimeType: 'image/png', buffer: png});
    await page.locator('#add-word-form button[type=submit]').click();
    await page.locator('#add-word-form').waitFor({state: 'detached'}); await ready();
    await page.locator('[data-screen=study]').click(); await ready();
    await page.getByRole('button', {name: 'Start recall lesson', exact: true}).click(); await ready();
    check((await state()).attempt.exercise === 'recall' && (await state()).questions.length === 1, 'Single-word recall did not start');
    check(await page.getByRole('button', {name: 'Got it', exact: true}).count() === 0, 'Recall exposes a grade before reveal');
    await page.waitForFunction(() => document.querySelector('.quiz-image')?.naturalWidth === 1);
    check(!(await page.locator('.quiz-shell').innerText()).includes('βιβλίο'), 'Recall exposes the expected term before reveal');
    await page.getByRole('button', {name: 'Reveal answer'}).click();
    const neutralTone = await page.locator('.feedback').evaluate(element => {
      const {color, backgroundColor} = window.getComputedStyle(element);
      return {color, backgroundColor, defaultColor: window.getComputedStyle(document.body).color};
    });
    check(neutralTone.color === neutralTone.defaultColor, 'A reveal without a typed answer is not neutral');
    check(await page.locator('#recall-match').count() === 0, 'An empty draft got a correctness result');
    await page.evaluate(() => window.dispatchEvent(new window.PageTransitionEvent('pageshow', {persisted: true})));
    await page.locator('#recall-draft').fill('βιβλιο');
    await page.getByRole('button', {name: 'Reveal answer'}).click();
    const revealedTerm = page.locator('#recall-answer');
    check((await revealedTerm.innerText()) === 'βιβλίο', 'Reveal does not display the expected term');
    check(await revealedTerm.evaluate(element => document.activeElement === element), 'Reveal did not focus the expected term');
    check((await page.locator('.feedback').innerText()).includes('βιβλιο'), 'Draft is unavailable for self-grading');
    check(await page.locator('#recall-match').innerText() === 'Incorrect.', 'A missing Greek accent did not get the short error label');
    check(await page.locator('.feedback.wrong').count() === 1, 'Incorrect typed answer has no error style');
    check((await state()).answers.length === 0, 'Checking an answer saved a grade');
    await page.evaluate(() => window.dispatchEvent(new window.PageTransitionEvent('pagehide', {persisted: true})));
    check(!(await page.locator('.quiz-shell').innerText()).includes('βιβλιο'), 'Page hide did not scrub the rendered draft');
    await page.evaluate(() => window.dispatchEvent(new window.PageTransitionEvent('pageshow', {persisted: true})));
    check(await page.locator('#recall-answer').count() === 0, 'Cached page restore retained an ungraded reveal');
    check((await page.locator('#recall-draft').inputValue()) === '', 'Cached page restore retained the draft');
    await page.locator('#recall-draft').fill('βιβλιο');
    await page.evaluate(() => window.dispatchEvent(new window.PageTransitionEvent('pagehide', {persisted: true})));
    check((await page.locator('#recall-draft').inputValue()) === '', 'Page hide did not scrub the unrevealed input');
    await page.reload(); await ready();
    await page.locator('[data-resume]').click();
    check((await page.locator('#recall-draft').inputValue()) === '', 'An unsubmitted recall draft survived reload');
    await page.getByRole('button', {name: 'Reveal answer'}).click();
    await page.getByRole('button', {name: 'Review again', exact: true}).click();
    await page.locator('#continue').waitFor(); await ready();
    check(await page.locator('.feedback.wrong').evaluate(element => window.getComputedStyle(element).backgroundColor) !== neutralTone.backgroundColor, 'Review again looks like the ungraded reveal');
    const savedRecall = await state();
    const freshContext = await page.context().browser().newContext();
    try {
      const freshPage = await freshContext.newPage();
      await freshPage.goto(root);
      await freshPage.locator('#account-email').fill(`lesson-second-${unique}@example.test`);
      await freshPage.locator('#account-password').fill(password);
      await freshPage.locator('#account-form button[type=submit]').click();
      await freshPage.waitForFunction(() => user && deckLoaded && !busy);
      await freshPage.locator('[data-screen=settings]').click();
      await freshPage.locator(`[name="learning-set"][value="${created.deck.id}"]`).check();
      await freshPage.waitForFunction(() => user && deckLoaded && !busy);
      await freshPage.locator('[data-screen=study]').click();
      await freshPage.locator('[data-resume]').click();
      await freshPage.locator('#continue').waitFor();
      check(await freshPage.locator('.feedback').innerText().then(value => value.includes('A word to revisit.')), 'Saved recall feedback is missing in another browser session');
    } finally { await freshContext.close(); }
    await page.reload(); await ready();
    check(/resume recall lesson/i.test(await page.locator('[data-resume]').innerText()), 'Study does not identify a saved recall lesson');
    await page.locator('[data-resume]').click();
    check(JSON.stringify(await state()) === JSON.stringify(savedRecall), 'Saved recall grade changed on reload');
    await advance();
    check((await page.locator('h1').innerText()).includes('Lesson complete'), 'Recall did not report a completed lesson');
    await page.getByRole('button', {name: 'Back to Study', exact: true}).click(); await ready();
    check(await page.getByText(/^Last recall lesson:/).count() === 1, 'Study does not identify the last recall result');
    await page.locator('[data-results]').click(); await ready();
    await page.locator('[data-start=mistakes]').click(); await ready();
    check((await state()).attempt.exercise === 'recall' && !(await state()).attempt.mode, 'Missed-word recall retry must be unscheduled');
    await page.locator('#recall-draft').fill('  ΒΙΒΛΊΟ  ');
    await page.getByRole('button', {name: 'Reveal answer'}).click();
    check(await page.locator('#recall-match').innerText() === 'Matches the expected answer.', 'A correct typed answer was not recognised');
    check(await page.locator('.feedback.wrong').count() === 0, 'A correct typed answer uses the error style');
    check((await state()).answers.length === 0, 'Checking a correct answer saved a grade');
    await page.getByRole('button', {name: 'Got it', exact: true}).click();
    await page.locator('#continue').waitFor(); await ready();
    check(await page.locator('.feedback').evaluate(element => window.getComputedStyle(element).backgroundColor) !== neutralTone.backgroundColor, 'Got it looks like the ungraded reveal');
    await advance();
    check(await page.getByRole('button', {name: 'Back to Study', exact: true}).count() === 1, 'Single-word recall retry has no way back to Study');
    passed.push('one-word recall reveal, local draft, saved feedback resume, results and retry');

    const longDeck = await recallPost('/api/authoring/decks', {requestId: unique + '-long-deck', title: 'LongLabel'.repeat(9),
      termLang: 'ar', meaningLang: 'en', termDir: 'rtl', meaningDir: 'ltr'});
    await recallPost(`/api/authoring/decks/${longDeck.deck.id}/words`, {requestId: unique + '-long-word', revision: longDeck.deck.revision,
      words: [{term: 'كلمات'.repeat(13), meaning: 'UnbrokenMeaning'.repeat(7)}]});
    const checkWidth = async (screen, selectors) => {
      for (const width of [320, 390, 768, 1280]) {
        await page.setViewportSize({width, height: 844});
        for (const direction of ['ltr', 'rtl']) {
          await page.evaluate(value => { document.documentElement.dir = value; }, direction);
          check(await page.evaluate(selectors => document.documentElement.scrollWidth <= innerWidth
            && selectors.every(selector => [...document.querySelectorAll(selector)].every(element => element.scrollWidth <= element.clientWidth + 1)), selectors), `${screen} overflows at ${width}/${direction}`);
        }
      }
      await page.evaluate(() => { document.documentElement.dir = 'ltr'; });
      await page.setViewportSize({width: 320, height: 568});
    };
    await page.reload(); await ready();
    await page.locator('[data-screen=settings]').click(); await ready();
    await checkWidth('Learning-set picker', ['.deck-options', '.deck-option']);
    await page.locator(`[name="learning-set"][value="${longDeck.deck.id}"]`).check(); await ready();
    await page.locator('[data-screen=study]').click(); await ready();
    await checkWidth('Study', ['.hero-copy .eyebrow']);
    await page.getByRole('button', {name: 'Start recall lesson', exact: true}).click(); await ready();
    await checkWidth('Recall prompt', ['.quiz-progress', '.prompt h1', '.answers']);
    const alignedWithPrompt = selector => page.locator(selector).evaluate(element => {
      const {left, right} = document.querySelector('.quiz-card').getBoundingClientRect();
      const {left: controlLeft, right: controlRight} = element.getBoundingClientRect();
      return Math.abs(left - controlLeft) < 1 && Math.abs(right - controlRight) < 1;
    });
    check(await alignedWithPrompt('#recall-draft'), 'The mobile Recall draft does not align with the prompt edges');
    await page.locator('#recall-draft').fill('كتابة'.repeat(50));
    await page.getByRole('button', {name: 'Reveal answer'}).click();
    await checkWidth('Revealed Recall', ['.answers', '.feedback', '.content-actions']);
    check(await alignedWithPrompt('.feedback') && await alignedWithPrompt('.content-actions'), 'Mobile Recall feedback and grading do not align with the prompt edges');
    const gradeButtons = await page.locator('[data-recall-grade]').evaluateAll(buttons => buttons.map(button => {
      const {top, width} = button.getBoundingClientRect();
      return {top, width};
    }));
    check(gradeButtons.length === 2 && Math.abs(gradeButtons[0].top - gradeButtons[1].top) < 1
      && Math.abs(gradeButtons[0].width - gradeButtons[1].width) < 1, 'Mobile Recall grading buttons do not share a row evenly');
    await page.getByRole('button', {name: 'Review again', exact: true}).click(); await ready();
    await checkWidth('Graded Recall', ['.feedback']);
    await advance();
    await checkWidth('Recall results', ['.result-row']);
    passed.push('long content stays within Study, Recall, results and Settings at four widths in LTR and RTL');
    check(errors.length === 0, `Browser errors: ${errors.join('; ')}`);
    return {passed, pageErrors: errors};
  } finally { await context.close(); }
}
