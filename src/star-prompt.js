// A dismissible sidebar card that asks a regular user to star AutoJob on GitHub.
// The main process decides when it is due; this only shows it and sends the answer.
const CHECK_INTERVAL = 3600000;

export function starPromptCard(api, before, {notice = () => {}} = {}) {
  if (!api.starPromptStatus || !before) return;
  const card = document.createElement('div');
  card.className = 'star-prompt';
  card.setAttribute('role', 'status');
  card.hidden = true;
  card.innerHTML =
    '<b>Is AutoJob saving you time?</b><small>A star on GitHub helps other job seekers find it.</small><div class="star-prompt-actions"><button type="button" class="primary" data-answer="star">Star on GitHub</button><button type="button" class="quiet" data-answer="later">Maybe later</button><button type="button" class="link" data-answer="never">Don’t ask again</button></div>';
  before.before(card);
  for (const button of card.querySelectorAll('button'))
    button.onclick = () => {
      card.hidden = true;
      api.starPromptAnswer(button.dataset.answer).catch((error) => notice(error.message));
    };
  const check = () =>
    api
      .starPromptStatus()
      .then((state) => {
        card.hidden = !state?.show;
      })
      .catch(() => {});
  check();
  setInterval(check, CHECK_INTERVAL);
}
