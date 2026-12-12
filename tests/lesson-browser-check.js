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
  const checkWidths = async (screen, selectors, inspect = async () => {}) => {
    const originalViewport = page.viewportSize();
    const originalDirection = await page.evaluate(() => document.documentElement.dir);
    for (const viewport of [{width: 320, height: 568}, {width: 390, height: 844}, {width: 768, height: 844}, {width: 1280, height: 900}]) {
      await page.setViewportSize(viewport);
      for (const direction of ['ltr', 'rtl']) {
        await page.evaluate(value => { document.documentElement.dir = value; }, direction);
        const label = `${screen} at ${viewport.width}/${direction}`;
        const problems = await page.evaluate(selectors => [
          ...(document.documentElement.scrollWidth > innerWidth ? ['page'] : []),
          ...selectors.filter(selector => {
            const elements = [...document.querySelectorAll(selector)];
            return !elements.length || elements.some(element => element.scrollWidth > element.clientWidth + 1);
          })
        ], selectors);
        check(!problems.length, `${label} has missing or overflowing elements: ${problems.join(', ')}`);
        await inspect(viewport.width, label);
      }
    }
    await page.evaluate(value => { document.documentElement.dir = value; }, originalDirection);
    await page.setViewportSize(originalViewport);
  };
  const enlarged = async (selector, inspect) => {
    const elements = page.locator(selector);
    const fonts = await elements.evaluateAll(nodes => nodes.map(node => {
      const style = node.getAttribute('style');
      node.style.fontSize = `${parseFloat(getComputedStyle(node).fontSize) * 2}px`;
      return style;
    }));
    try { await inspect(); }
    finally {
      await elements.evaluateAll((nodes, styles) => nodes.forEach((node, index) => {
        if (styles[index] === null) node.removeAttribute('style');
        else node.setAttribute('style', styles[index]);
      }), fonts);
    }
  };
  const textFits = async selector => page.locator(selector).evaluateAll(nodes => nodes.every(node => {
    const bounds = node.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(node);
    return node.scrollWidth <= node.clientWidth + 1 && [...range.getClientRects()]
      .every(rect => rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1);
  }));
  const checkStudy = async (state, controls) => {
    const found = await page.locator('.study-actions>button').evaluateAll(buttons => buttons.map(button =>
      button.hasAttribute('data-resume') ? 'resume' : button.dataset.start));
    check(JSON.stringify(found) === JSON.stringify(controls), `${state} Study has unexpected action controls: ${found.join(', ')}`);
    await checkWidths(`${state} Study`, ['.hero-copy .eyebrow', '.hero-copy h2', '.study-actions', '.study-actions>button',
      '.study-recall', '.study-recall>p', '.nav button'], async (width, label) => {
      const spacing = await page.locator('.study-actions').evaluate(group => {
        const actions = [...group.querySelectorAll('button')].map(button => button.getBoundingClientRect());
        const recall = group.nextElementSibling.querySelector('p').getBoundingClientRect();
        return {recall: recall.top - group.getBoundingClientRect().bottom,
          actions: actions.slice(1).map((next, index) => {
            const previous = actions[index];
            return Math.max(next.top - previous.bottom, next.left - previous.right, previous.left - next.right);
          })};
      });
      check(spacing.recall >= 6 && spacing.actions.every(gap => gap >= 5), `${label} has touching Study actions or Recall status`);
      if (width < 780) {
        const widths = await page.locator('.nav button').evaluateAll(buttons => buttons.map(button => button.getBoundingClientRect().width));
        check(widths.length === 3 && Math.max(...widths) - Math.min(...widths) < 1, `${label} has unequal navigation targets`);
      }
      if (width === 320) await enlarged('.nav button', async () => {
        check(await textFits('.nav button'), `${label} clips a navigation label at 200% text`);
      });
    });
  };
  try {
    await page.goto(root);
    await page.locator('#account-form').waitFor();
    await register('first');
    check(await page.locator('[data-start=lesson]').count() === 1, 'Study has no default short lesson action');
    check((await summary()).new === 10, 'Fresh learner does not have ten new Greek words');
    check(await page.locator('[data-start=all]').count() === 1, 'Optional full practice disappeared');
    await checkStudy('Fresh', ['lesson', 'all']);
    passed.push('fresh Study actions and navigation fit four widths in LTR and RTL, including doubled navigation text');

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
    await checkStudy('Active lesson', ['resume', 'lesson', 'all']);
    await page.locator('[data-resume]').click();
    check(JSON.stringify(await state()) === JSON.stringify(first), 'Lesson feedback/questions changed after reload');
    passed.push('first-answer review state and exact lesson feedback survive reload and resume');

    await advance();
    const beforeFailure = await state();
    await page.route('**/api/training/*/answer*', route => route.abort(), {times: 1});
    const id = await page.evaluate(() => questions[position].word.id);
    await page.locator(`[data-answer="${id}"]`).click();
    await page.locator('[data-retry]').waitFor();
    check(await page.locator(`[data-answer="${id}"]`).getAttribute('aria-pressed') === 'true', 'Failed save lost the selected answer before retry');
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
    await checkStudy('Up-to-date', ['all']);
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
    await page.locator('[data-vocab-view=all]').click();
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


    await page.getByRole('button', {name: 'Back to Study', exact: true}).click(); await ready();
    const vocabulary = () => page.getByRole('button', {name: 'Vocabulary', exact: true}).click();
    const dailyControl = action => page.locator(`[data-daily-action="${action}"]`);
    const cardPosition = () => page.locator('.quiz-card').evaluate(card => {
      const {x, y, width, height} = card.getBoundingClientRect();
      return {x, y, width, height, scroll: window.scrollY};
    });
    const checkCardPosition = async (positionBefore, action) => {
      const after = await cardPosition();
      check(Object.keys(after).every(key => Math.abs(after[key] - positionBefore[key]) < 1), `${action} moved the quiz card or scroll`);
      check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${action} overflows the phone width`);
    };
    await page.setViewportSize({width: 320, height: 568});
    await vocabulary();
    await page.getByText('Missed today', {exact: true}).waitFor();
    await dailyControl('start').click();
    const draft = 'synthetic local draft';
    await page.locator('#daily-draft').fill(draft);
    const sent = [];
    let abortDeclaration = true;
    await page.route('**/api/today', async route => {
      if (route.request().method() !== 'POST') return route.continue();
      const payload = route.request().postDataJSON();
      sent.push(payload);
      if (payload.action === 'declare' && abortDeclaration) {
        abortDeclaration = false;
        await route.abort();
      } else {
        await route.continue();
      }
    });
    const beforeDeclaration = await cardPosition();
    await dailyControl('declare').evaluate(button => button.click());
    await page.locator('[data-retry]').waitFor();
    check(await page.locator('#daily-answer').count() === 0, 'Failed declaration exposed the answer');
    await page.locator('[data-retry]').evaluate(button => button.click());
    await page.locator('#daily-answer').waitFor();
    await checkCardPosition(beforeDeclaration, 'Declaration retry');
    check(sent.filter(payload => payload.action === 'declare').length === 2, 'The declaration retry did not resubmit once');
    check(sent[0].occurrenceId === sent[1].occurrenceId, 'Declaration retry changed the prompt occurrence');
    check(!JSON.stringify(sent).includes(draft) && sent.every(payload => !Object.hasOwn(payload, 'draft')), 'Daily recall sent the local draft');
    await page.reload(); await ready();
    await page.locator('#daily-answer').waitFor();
    check(await page.locator('#daily-answer').innerText() === 'βιβλίο', 'Reload lost the saved answer comparison');
    check(!(await page.locator('.quiz-shell').innerText()).includes(draft), 'Reload restored a local draft');
    await dailyControl('miss').click();
    await page.locator('#daily-draft').waitFor();

    const beforeReveal = await cardPosition();
    await dailyControl('reveal').evaluate(button => button.click());
    await page.locator('#daily-answer').waitFor();
    await checkCardPosition(beforeReveal, 'Show answer');
    check(await dailyControl('confirm').count() === 0, 'Showing the answer permits a recall credit');
    await page.getByRole('button', {name: 'Leave practice', exact: true}).click();
    await page.getByText('Needed the answer', {exact: true}).waitFor();
    await dailyControl('start').click();
    await page.locator('#daily-answer').waitFor();
    await dailyControl('next').click();
    await dailyControl('declare').click();
    await dailyControl('confirm').click();
    await page.getByText('You’ve finished today’s reviews.', {exact: true}).waitFor();
    await page.reload(); await ready();
    if (!await page.getByText('You’ve finished today’s reviews.', {exact: true}).count()) await vocabulary();
    await page.getByText('You’ve finished today’s reviews.', {exact: true}).waitFor();
    check(await dailyControl('start').count() === 0, 'A future review remained in today’s queue');
    await page.locator('[data-vocab-view=all]').click();
    await page.locator('.word-card').getByText('βιβλίο', {exact: true}).click();
    const progress = page.locator('.settings-card').filter({has: page.getByRole('heading', {name: 'Word progress', exact: true})});
    await progress.getByText('Recalled without help on 1 day.', {exact: true}).waitFor();
    await progress.getByText(/^Needed the answer · /).waitFor();
    await progress.getByText(/^Next review · /).waitFor();
    await page.unroute('**/api/today');
    await page.setViewportSize({width: 390, height: 844});
    passed.push('daily recall preserves reveal and retry state, local drafts and phone layout through completion and reload');

    const longDeck = await recallPost('/api/authoring/decks', {requestId: unique + '-long-deck', title: 'LongLabel'.repeat(9),
      termLang: 'ar', meaningLang: 'en', termDir: 'rtl', meaningDir: 'ltr'});
    await recallPost(`/api/authoring/decks/${longDeck.deck.id}/words`, {requestId: unique + '-long-words', revision: longDeck.deck.revision,
      words: Array.from({length: 4}, (_, index) => ({term: 'كلمات'.repeat(13) + (index + 1), meaning: 'UnbrokenMeaning'.repeat(7) + (index + 1)}))});
    const checkColumns = async (selector, count, label) => {
      const columns = await page.locator(selector).evaluate(element => getComputedStyle(element).gridTemplateColumns.split(' ').length);
      check(columns === count, `${label} has ${columns} columns instead of ${count}`);
    };
    const progressHasSeparator = () => page.locator('.quiz-progress p').evaluate(element =>
      element.textContent === `${element.querySelector('.quiz-title').textContent} ${element.querySelector('.question-count').textContent}`);
    await page.reload(); await ready();
    await page.locator('[data-screen=settings]').click(); await ready();
    await checkWidths('Learning-set picker', ['.deck-options', '.deck-option'], (_, label) => checkColumns('.deck-options', 1, label));
    await page.locator(`[name="learning-set"][value="${longDeck.deck.id}"]`).check(); await ready();
    await page.locator('[data-screen=study]').click(); await ready();
    await checkStudy('Long-label', ['lesson', 'all']);

    await page.locator('[data-start=all]').click(); await ready();
    check(await page.locator('.answer-term').count() === 4, 'Long-content question lacks four multiple-choice answers');
    check(await progressHasSeparator(), 'Multiple-choice title and question count have no space between them');
    const choiceSelectors = ['.quiz-progress', '.prompt h1', '.answers', '.answer', '.answer-term'];
    const choiceGrid = (_, label) => checkColumns('.answers', 2, label);
    await checkWidths('Multiple-choice prompt', choiceSelectors, choiceGrid);
    await answer(false);
    await checkWidths('Multiple-choice feedback', [...choiceSelectors, '.feedback', '.feedback>div'], choiceGrid);
    await advance();
    while ((await state()).attempt.status !== 'completed') { await answer(true); await advance(); }
    await checkWidths('Multiple-choice results', ['.result-row', '.result-row>div', '.result-actions']);
    passed.push('long multiple-choice prompts, feedback and results fit four widths in LTR and RTL');

    await page.getByRole('button', {name: 'Back to Study', exact: true}).click(); await ready();
    await page.getByRole('button', {name: 'Start recall lesson', exact: true}).click(); await ready();
    check(await progressHasSeparator(), 'Recall title and question count have no space between them');
    const alignedWithPrompt = selector => page.locator(selector).evaluate(element => {
      const {left, right} = document.querySelector('.quiz-card').getBoundingClientRect();
      const {left: controlLeft, right: controlRight} = element.getBoundingClientRect();
      return Math.abs(left - controlLeft) < 1 && Math.abs(right - controlRight) < 1;
    });
    await checkWidths('Recall prompt', ['.quiz-progress', '.prompt h1', '.answers'], async (width, label) => {
      if (width <= 390) check(await alignedWithPrompt('#recall-draft'), `${label} draft does not align with the prompt edges`);
    });
    await page.locator('#recall-draft').fill('كتابة'.repeat(50));
    await page.getByRole('button', {name: 'Reveal answer'}).click();
    const gradeButtons = '[data-recall-grade]';
    const gradesShareRow = () => page.locator(gradeButtons).evaluateAll(buttons => {
      const [first, second] = buttons.map(button => button.getBoundingClientRect());
      return buttons.length === 2 && Math.abs(first.top - second.top) < 1 && Math.abs(first.width - second.width) < 1;
    });
    const gradeWordsStayWhole = () => page.locator(gradeButtons).evaluateAll(buttons => buttons.every(button => {
      const node = button.firstChild;
      const range = document.createRange();
      return [...node.textContent.matchAll(/\S+/g)].every(word => {
        range.setStart(node, word.index);
        range.setEnd(node, word.index + word[0].length);
        return range.getClientRects().length === 1;
      });
    }));
    await checkWidths('Revealed Recall', ['.answers', '.feedback', '.content-actions', gradeButtons], async (width, label) => {
      if (width <= 390) {
        check(await alignedWithPrompt('.feedback') && await alignedWithPrompt('.content-actions'),
          `${label} feedback and grading do not align with the prompt edges`);
        check(await gradesShareRow(), `${label} grading buttons do not share a row evenly`);
        await enlarged(gradeButtons, async () => {
          check(await gradesShareRow() && await textFits(gradeButtons) && await gradeWordsStayWhole(),
            `${label} clips or splits a grading word at 200% text`);
        });
      }
      if (width === 1280) {
        const baseline = await page.locator('.answers').evaluate(grid => {
          const bounds = grid.getBoundingClientRect();
          const feedback = grid.querySelector('.feedback').getBoundingClientRect();
          const actions = grid.querySelector('.content-actions').getBoundingClientRect();
          const gap = Math.max(actions.left - feedback.right, feedback.left - actions.right);
          return gap === 12 && Math.abs(feedback.width - actions.width) < 1
            && feedback.top - bounds.top === 19 && actions.top - bounds.top === 20;
        });
        check(baseline, `${label} changed the original two-column reveal spacing`);
      }
    });
    await page.getByRole('button', {name: 'Review again', exact: true}).click(); await ready();
    await checkWidths('Graded Recall', ['.feedback', '.feedback>div']);
    await advance();
    while ((await state()).attempt.status !== 'completed') {
      await page.getByRole('button', {name: 'Reveal answer'}).click();
      await page.getByRole('button', {name: 'Got it', exact: true}).click(); await ready();
      await advance();
    }
    await checkWidths('Recall results', ['.result-row', '.result-row>div', '.result-actions']);
    passed.push('long Recall fits four widths, aligns both narrow directions and retains desktop reveal spacing');
    check(errors.length === 0, `Browser errors: ${errors.join('; ')}`);
    return {passed, pageErrors: errors};
  } finally { await context.close(); }
}
