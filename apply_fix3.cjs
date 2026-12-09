const fs = require('fs');

const content = fs.readFileSync('C:\\Users\\Esteban Selvaggi\\Desktop\\AI_Agent\\Gas_Station\\src\\routes\\operativa.ts', 'utf8');

// Update the comment above the function
const oldComment = `// El playero solo entra a /operativa y a la rendici\u00F3n del turno.
// Caja, ventas, actividades, sorteo y resumen diario son del admin.`;

const newComment = `// El playero (store_manager) entra a /operativa, /operativa/ordenes y /operativa/rendicion*.
// Caja, ventas, actividades, sorteo y resumen diario son del admin.`;

if (content.includes(oldComment)) {
  const newContent = content.replace(oldComment, newComment);
  fs.writeFileSync('C:\\Users\\Esteban Selvaggi\\Desktop\\AI_Agent\\Gas_Station\\src\\routes\\operativa.ts', newContent, 'utf8');
  console.log('Updated comment successfully');
} else {
  console.log('Comment not found');
}