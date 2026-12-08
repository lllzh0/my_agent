{{#each instructions}}
<selected_instruction path="{{path}}">
{{content}}
</selected_instruction>
{{/each}}
{{#each systemAdditions}}
{{this}}
{{/each}}
{{#if skills.length}}
<available_skills>
{{#each skills}}
<skill name="{{name}}" path="{{filePath}}">{{description}}</skill>
{{/each}}
</available_skills>
Read the selected skill's file when relevant.
{{/if}}
