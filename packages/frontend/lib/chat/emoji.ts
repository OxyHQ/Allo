// The compact categories in the Allo composer. Bloom's picker owns layout,
// filtering, skin tones and accessibility. No message text is sent to a search service.
export const quickReactions = ['❤️', '👍', '👎', '😂', '😍'];

export const emoji = {
  smileys:
    '😀 😃 😄 😁 😆 😅 😂 🤣 😊 😇 🙂 🙃 😉 😌 😍 🥰 😘 😗 😙 😚 😋 😛 😜 🤪 😝 🤑 🤗 🤭 🤫 🤔 🤐 🤨 😐 😑 😶 😏 😒 🙄 😬 🤥 😎 🤩 🥳 🥸 🥴 😞 😟 😠 😡 😢 😭 😤 😖 😣 😥 😰 😨 😱 😳 🤯 😦 😧 😮 😲 😴 😪 🤤 😵 🤢 🤮 🤧 🥵 🥶 😷 🤒 🤕 👻 💩 🤡 👾 👽 🤖 🎃 🙈 🙉 🙊',
  gestures:
    '👏 👍 👎 👊 ✊ 🤛 🤜 🤞 ✌️ 🤟 🤘 👌 🤏 👈 👉 👆 👇 ☝️ ✋ 🤚 🖐️ 🖖 👋 🤙 💪 🦾 🙏 🤝 ✍️ 💅 🤳',
  hearts: '❤️ 🧡 💛 💚 💙 💜 🖤 🤍 🤎 💘 💝 💖 💗 💓 💞 💕 💌 💋 💍 💐 🌹 🌺 🌻 🌷',
  nature:
    '🐶 🐱 🐭 🐹 🐰 🐻 🐼 🐨 🐯 🦁 🐮 🐷 🐸 🐵 🐒 🐔 🐧 🐦 🦅 🦋 🐛 🐝 🐢 🐍 🐳 🐠 🐙 🐚 🦀 🦐 🦄 🦎 🌲 🌳 🌴 🌵 🌿 🍀 🍁 🍂',
  food: '🍎 🍊 🍋 🍌 🍉 🍇 🍓 🍒 🍑 🍍 🥑 🥭 🥔 🥕 🌽 🌶️ 🍔 🍕 🌮 🌯 🍿 🥪 🍳 🍰 🎂 🍭 🍫 🍩 🍦 🍷 🍺 ☕',
  activities: '⚽ 🏀 🏈 ⚾ 🎾 🏐 🎱 🏓 🎸 🎵 🎶 🎤 🎬 🎨 🎮 🎲 🏆 🏅 🥇 🥈 🥉 🎯 🧩 🎭',
  objects:
    '💡 📱 💻 📷 📹 📺 📣 🔔 📧 📝 📖 📚 💰 💎 🔮 🔭 💣 🔪 🛡️ 🔑 🔒 📦 🎁 🎈 🎉 🎊 🏁 🚩 🏳️ 🏴 ✉️ 📌',
  symbols:
    '✨ 🌟 💫 🔥 💥 💯 ‼️ ❗ ❓ ✅ ❌ 🚫 💤 💨 💦 🎵 🎶 ♻️ ⚛️ 🔯 ☮️ ☢️ ☣️ 📴 🔈 ⭐ 🌠 ⚡ 🌈 ☀️ 🌤️ ⛅ 🌧️',
};

export function rememberEmoji(recent: string[], glyph: string) {
  const i = recent.indexOf(glyph);
  if (i >= 0) recent.splice(i, 1);
  recent.unshift(glyph);
  if (recent.length > 32) recent.length = 32;
}
