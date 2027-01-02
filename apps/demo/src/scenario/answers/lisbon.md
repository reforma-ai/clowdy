Two days, mostly on foot. The ferry on Sunday is the one thing to book.

### Saturday

```clowdy-ui
{@body const events = [{id:"a",time:"10:00",label:"Coffee and pastéis in Belém"},{id:"b",time:"11:30",label:"Walk along the river to the tower"},{id:"c",time:"14:00",label:"Lunch at the Time Out market"},{id:"d",time:"16:30",label:"Tram 28 up to Graça"},{id:"e",time:"19:45",label:"Sunset at Senhora do Monte"}]}

<box gap={0} padding={{x:1}}>
  {#each events as event, index}
    <row gap={1} align="stretch">
      <box flex="0 0 12px" align="center" gap={0}>
        <box width={2} height={index === 0 ? 5 : 9} background={index === 0 ? "transparent" : "surface-tertiary"}/>
        <box width={8} height={8} radius="full" background="primary"/>
        {#if index < events.length - 1}<box width={2} flex={1} background="surface-tertiary"/>{/if}
      </box>
      <box flex={1} gap={0}>
        {#if index > 0}<box height={4}/>{/if}
        <row gap={2} align="start">
          <box flex="0 0 44px"><text color="secondary">{event.time}</text></box>
          <box flex={1}><text>{event.label}</text></box>
        </row>
        {#if index < events.length - 1}<box height={4}/>{/if}
      </box>
    </row>
  {/each}
</box>
```

### What it costs

```clowdy-ui
<Chart content={{chartType:"pie",data:[{name:"Flights",value:180},{name:"Hotel",value:210},{name:"Food",value:120},{name:"Transport",value:35}],nameKey:"name",valueKey:"value"}}/>
```

About **$545** for one. Sunday is Cacilhas: ferry at 11:00, lunch by the water, back for the 19:20 flight.
