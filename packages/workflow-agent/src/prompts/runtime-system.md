{{base}}
{{#if collaboration}}
{{{collaboration}}}
{{/if}}
{{#if projectRules}}
{{{projectRules}}}
{{/if}}
{{#if skills.length}}
<temporarily_available_skills>
{{#each skills}}
<skill name="{{name}}" path="{{filePath}}">{{description}}</skill>
{{/each}}
</temporarily_available_skills>
Use request_skill to load these approved skills.
{{/if}}
