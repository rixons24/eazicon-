// Adds a "show password" button to every .password field.
document.querySelectorAll('.password').forEach(box => {
  const input = box.querySelector('input');
  const button = document.createElement('button');
  button.type = 'button';
  const draw = () => {
    const shown = input.type === 'text';
    button.setAttribute('aria-label', shown ? 'Hide password' : 'Show password');
    button.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.500-7 10-7 10 7 10 7-3.500 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/>${shown ? '<path d="M4 4l16 16"/>' : ''}</svg>`;
  };
  button.addEventListener('click', () => { input.type = input.type === 'password' ? 'text' : 'password'; draw(); });
  box.append(button);
  draw();
});
