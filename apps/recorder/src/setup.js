const input = document.getElementById('server')
const error = document.getElementById('error')
const submitBtn = document.getElementById('submit')
const localBtn = document.getElementById('use-local')

Promise.all([window.setup.current(), window.setup.hasBundledServer()]).then(([url, hasBundled]) => {
  input.value = typeof url === 'string' && url !== '' ? url : 'http://127.0.0.1:8787'
  if (hasBundled) {
    localBtn.hidden = false
  }
  input.focus()
  input.select()
})

async function submitUrl(rawUrl) {
  error.textContent = ''
  submitBtn.disabled = true
  localBtn.disabled = true
  const previousText = submitBtn.textContent
  submitBtn.textContent = '连接中…'
  try {
    const result = await window.setup.save(rawUrl)
    if (!result.ok) {
      error.textContent = result.message || '保存失败'
    }
  } finally {
    submitBtn.disabled = false
    localBtn.disabled = false
    submitBtn.textContent = previousText
  }
}

document.getElementById('form').addEventListener('submit', (event) => {
  event.preventDefault()
  void submitUrl(input.value)
})

localBtn.addEventListener('click', () => {
  input.value = 'http://127.0.0.1:8787'
  void submitUrl(input.value)
})

document.getElementById('cancel').addEventListener('click', () => window.setup.cancel())
