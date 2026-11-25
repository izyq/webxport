const input = document.getElementById('server')
      const error = document.getElementById('error')
      window.setup.current().then((url) => {
        if (typeof url === 'string' && url !== '') input.value = url
        input.focus()
      })
      document.getElementById('form').addEventListener('submit', async (event) => {
        event.preventDefault()
        error.textContent = ''
        const result = await window.setup.save(input.value)
        if (!result.ok) {
          error.textContent = result.message || '保存失败'
        }
      })
      document.getElementById('cancel').addEventListener('click', () => window.setup.cancel())
