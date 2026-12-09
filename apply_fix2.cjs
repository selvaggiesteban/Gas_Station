const fs = require('fs');

const content = fs.readFileSync('C:\\Users\\Esteban Selvaggi\\Desktop\\AI_Agent\\Gas_Station\\src\\routes\\operativa.ts', 'utf8');

// Find and replace the condition line
const oldCondition = "if (path !== '/operativa' && !path.startsWith('/operativa/rendicion'))";
const newCondition = `const allowed =
      path === '/operativa' ||
      path.startsWith('/operativa/rendicion') ||
      path.startsWith('/operativa/ordenes');
    if (!allowed)`;

if (content.includes(oldCondition)) {
  const newContent = content.replace(oldCondition, newCondition);
  fs.writeFileSync('C:\\Users\\Esteban Selvaggi\\Desktop\\AI_Agent\\Gas_Station\\src\\routes\\operativa.ts', newContent, 'utf8');
  console.log('Replaced condition successfully');
} else {
  console.log('Condition not found');
}