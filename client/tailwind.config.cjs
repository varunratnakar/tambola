const themes = ['harrypotter', 'fun', 'kids', 'professional'];
const themedParts = ['theme', 'tickets', 'ticket', 'header', 'grid', 'prize'];

module.exports = {
  content: ['./index.html', './src/**/*.{jsx,js,ts,tsx}'],
  // Theme classes are assembled at runtime (`ticket-${theme}`), so Tailwind can't detect them
  safelist: themedParts.flatMap((part) => themes.map((theme) => `${part}-${theme}`)),
  theme: {
    extend: {},
  },
  plugins: [],
};
