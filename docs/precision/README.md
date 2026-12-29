# Por que a precisão do Prunae aparece como 1% ou 2%?

**Estudo de 29/12/2026 · Código examinado em `94a2d6f` · freecorps/prunae**

> **Atualização após o estudo.** O diagnóstico abaixo descreve a versão examinada. A correção no checkout
> separa votos, correções verificadas e cobertura, recalcula contadores antigos por organização e registra
> o canal de publicação. A migração começa com a primeira chamada contabilizada ou nova revisão após a implantação.
> A taxa considera o voto mais recente por achado publicado. Sem evidência de publicação, descartes antigos
> ficam fora da conta. A cobertura usa PRs com rodada não cancelada registrada como denominador e exige
> pelo menos um arquivo revisado em rodada concluída. Não inclui PRs que nunca chegaram ao serviço.
>
> Também foram implementados a retomada única após falta de cota, o tratamento de diffs grandes, ajustes
> de geração, verificação e deduplicação e a [comparação pareada local](../EVAL.md#paired-estimates).
> Ainda faltam medições com tráfego real e julgamento independente dos novos achados. Nenhuma simulação
> fornece uma estimativa da precisão real em produção.

**Decisão recomendada.** Suspender o uso de *Precision* do Overview para comparar modelos ou bots.
O cálculo transforma descartes internos em rejeições de usuários. Na amostra do GitHub, há quase 15 descartes
por achado publicado. Só esse erro já consegue produzir os dois percentuais relatados. A primeira mudança deve
ser corrigir a medição e recalcular o histórico. Aumentar a exigência do verificador agora pode reduzir ainda
mais o número exibido, mesmo que elimine comentários ruins.

A precisão da organização continua desconhecida. A análise usa o código, os relatórios que o Prunae publicou
no GitHub, as conversas dos PRs, os commits e as avaliações congeladas no repositório. Não houve acesso às linhas
privadas do shard da organização, aos votos na dashboard ou aos rastros de produção no R2. A análise não altera o
produto nem chama modelos pagos.

## 1. O que entrou na conta

O [Overview](../../apps/web/src/components/overview/kpi-strip.tsx#L127) exibe a fração do servidor como percentual
inteiro. O [servidor](../../apps/api/src/overview/pulse.ts#L85) divide `accepted` por `accepted + rejected`, com
`null` se a soma for zero. A divisão e a escala estão corretas. O erro acontece ao escolher as linhas.

| Evento | Registro atual | Efeito no Overview |
|---|---|---|
| [Filtro de evidência](../../apps/api/ember/gates.ts#L123) elimina uma hipótese | `dismissed` | +1 publicado, +1 rejeitado |
| [Verificador](../../apps/api/ember/reviewPipeline.ts#L1792) decide algo diferente de `post` | [`dismissed`](../../apps/api/ember/reviews.ts#L915) | Mesmo efeito, inclusive em casos retidos ou preexistentes mencionados à parte |
| [Publicação](../../apps/api/src/review/publish.ts#L354) combina duplicatas ou omite repetições e nits | `dismissed` | Mesmo efeito |
| Usuário [descarta um achado](../../apps/api/ember/findings.ts#L81) | `feedback=dismiss`, geralmente `dismissed` | Mesmo efeito de um filtro |
| Achado publicado sem resposta | `posted` | Entra no volume, fica fora da razão |
| Conversa fechada no GitHub | [`resolved`](../../apps/api/ember/findings.ts#L262) | Conta como aceitação mesmo sem voto |
| Bot [se retrata numa contestação](../../apps/api/ember/chat.ts#L574) | `feedback=dismiss` e `verification=fixed` | Conta como aceitação porque `fixed` ganha precedência |

O problema afeta o total publicado, a razão, a série diária e a comparação entre semanas. O próprio
[teste existente](../../apps/api/test/overview-pulse.test.ts#L31) espera que um `dismissed` sem voto seja
rejeição. A regra já existia antes da pré-agregação. O [cache por review](../../apps/api/ember/reviews.ts#L976)
a perpetua em `pulseCounts`. A [consulta](../../apps/api/ember/overview.ts#L46) usa a data de início do review,
compara duas janelas móveis de sete dias e aceita os contadores gravados. Uma reação posterior muda a coorte antiga.

### Reprodução com o código real

Nos [dados por rodada](reviews.csv), os filtros de entrada examinaram 500 hipóteses e 32 chegaram ao total
*Findings*. A simulação cria 468 linhas `dismissed` sem feedback e distribui sinais hipotéticos entre os 32
publicados. O [script](../../apps/api/eval/precision-study.ts) executa `buildPulse` tanto com linhas individuais
quanto com `countFindings` pré-agregado. Em seguida repete cada cenário removendo apenas os 468 descartes.

| Sinais simulados nos 32 publicados | Conta atual | Exibição | Mesmos sinais sem descartes internos |
|---|---:|---:|---:|
| Nenhum | 0/468 | 0% | Sem avaliação |
| 5 resolvidos, 1 rejeitado, 26 em aberto | 5/474 | **1%** | 5/6 = 83,3% |
| 8 resolvidos, 1 rejeitado, 23 em aberto | 8/477 | **2%** | 8/9 = 88,9% |

Os dois últimos percentuais à direita ilustram o efeito do denominador. Não estimam a precisão real.
Mesmo com os 32 aceitos, o teto nessa simulação seria 32/500 = 6,4%. Um review sem achado algum pode
piorar o indicador. No [PR #140](https://github.com/freecorps/prunae/pull/140), por exemplo, o relatório
mostra dez hipóteses descartadas pelo verificador, zero achados publicados.

## 2. O que aconteceu nos PRs

Ordenei os PRs mesclados pela última atualização e examinei os 46 primeiros. O mais recente era o #140.
As 71 rodadas do Prunae vão de 22/12 às 23:15 a 29/12 às 17:00 UTC. Incluí novas rodadas, conversas resolvidas,
reviews parciais e PRs sem achados. O [CSV](reviews.csv) fixa a seleção exata. Um PR pode contribuir com
várias rodadas. A seleção exclui PRs abertos, fechados sem merge e outros repositórios. As datas são de publicação
no GitHub. Por esses motivos, esta amostra não reproduz a janela exata do Overview.

| Etapa | Quantidade | Como interpretar |
|---|---:|---|
| Rascunhos examinados pelos filtros | 500 | Total inicial nos relatórios |
| Retirados pelos filtros | 17 | Sem decisão do autor |
| Refutados ou descartados na verificação | 420 | Inclui limites de orçamento, sem equivalência com 420 refutações do modelo |
| Retidos ou tratados fora da lista principal | 29 | Inclui casos preexistentes e incertos |
| Duplicatas combinadas na publicação | 2 | Descartes adicionais |
| Achados publicados na contagem principal | **32** | 11 inline, 21 no resumo, em 14 PRs |

O balanço fecha nas 71 linhas. Usei os campos *evidence gates*, *refuted or dropped*, *not confirmed*,
duplicatas e *Findings* dos [diagnósticos](../../apps/api/src/review/publish.ts#L475). A coluna `held` usa
*not confirmed*, que também pode incluir problemas confirmados como preexistentes. Somar *confirmed* de novo
duplicaria parte dos casos. `quota=1` indica zero arquivos revisados com esgotamento de cota declarado.
`inline` conta comentários, que podem agrupar vários achados. Aqui as 11 conversas e as 21 entradas dos
resumos permitem reconciliar os 32 itens. Menções de problemas preexistentes e pedidos de inspeção humana
são separados da lista principal.

**Cobertura operacional.** Em 16/71 rodadas (22,5%) o relatório registrou falta de cota e zero arquivos
revisados. Dos 13 PRs afetados, #125 e #126 tiveram novas rodadas úteis. Em 11/46 PRs (23,9%, #79 e #115–124)
só encontrei rodadas sem cobertura. Isso reduz a oportunidade de descobrir problemas. Não é evidência de
falso positivo nem de que o problema de cota persiste hoje. No #125, duas rodadas também atingiram o teto
de 25 verificações, deixando 8 e 11 hipóteses de fora. Vale medir quantas eram úteis antes de ampliar o limite.

### Auditoria dos 32 achados

Comparei as alegações com as respostas e as alterações no código. Usei uma única classificação por item.
**C** indica correção correspondente à alegação central, **R** indica que o código ou um teste contradiz o
alerta como escrito, **D** marca repetição de uma causa já contada e **U** mantém o caso inconclusivo.
A [trilha por PR](audit.md) permite contestar cada decisão. Foi uma leitura técnica individual, sem avaliação
cega independente. Uma correção posterior pode ter outras causas.

| Canal | Correção correspondente | Contradito | Repetição | Inconclusivo | Total |
|---|---:|---:|---:|---:|---:|
| Inline | 8 | 1 | 2 | 0 | 11 |
| Resumo | 8 | 2 | 0 | 11 | 21 |
| Total | **16** | **3** | **2** | **11** | **32** |

- **Há utilidade demonstrável.** 16 dos 32 itens têm uma mudança correspondente. Oito vieram do resumo.
  Desligar todos os avisos de baixa severidade perderia informação útil nessa amostra.
- **Há ruído real.** Duas repetições e três alegações contraditas representam 5/32 dos itens.
  Os 11 inconclusivos impedem usar apenas os 19 casos decididos para estimar a população.
  Se o critério for um alerta correto e único por publicação, atribuir zero ou um ponto a cada inconclusivo
  dá uma faixa de sensibilidade de 50,0% a 84,4% nesta amostra. Não é intervalo de confiança.
- **Fechar conversa é um sinal fraco.** As 11 threads estavam resolvidas na coleta. Entre elas há uma
  contestação sustentada por testes e duas repetições. O histórico privado de votos pode divergir do GitHub.
- **Atraso e seleção importam.** Os PRs mais recentes tiveram menos tempo de resposta. Achados no resumo
  não têm a mesma oportunidade de ganhar reações. Um único PR (#137) concentra quatro das 16 correções.

## 3. O que dá para comparar com outros bots

O [conjunto histórico](../EVAL.md) contém 76 PRs de cinco repositórios, 278 problemas corrigidos e 186
rejeitados. Cada problema conta uma vez para cada bot citado como fonte. Só entram casos com decisão conhecida.
Os grupos de PRs variam, bots podem compartilhar um problema e um bot sem rótulo pode ter revisado o PR.

| Fonte | PRs com atribuição | Corrigidos | Rejeitados |
|---|---:|---:|---:|
| Prunae | 12 | 15 | 6 |
| Gitar | 26 | 38 | 4 |
| CodeRabbit | 7 | 24 | 6 |
| Cursor | 11 | 28 | 0 |
| Mira | 70 | 199 | 175 |

15/21 (71,4%) é a fração corrigida entre rótulos históricos atribuídos ao Prunae. O conjunto omite itens
ignorados e foi construído a partir das descobertas dos próprios bots. Zero rejeições de Cursor tampouco
estabelece 100% de precisão. Das seis rejeições do Prunae, três foram por contexto insuficiente, duas por
comportamento intencional e uma por leitura incorreta. É um indício para escolher experimentos, com poucos casos.

**Há três medições diferentes no produto.** O Overview mistura decisões internas e sinais posteriores.
O [Quality Lab](../../apps/api/ember/quality.ts#L1276) calcula TP/(TP+FP) nos pares completos, contando como
FP tudo que não casa com a referência. O [comparador](../../packages/core/src/quality.ts#L126) usa arquivo,
proximidade de até cinco linhas e categoria ou interseção de palavras. Pode aceitar defeitos distintos na
mesma região ou penalizar descobertas novas. Já o [eval offline](../EVAL.md#scoring) usa por padrão oito linhas
e um juiz de equivalência e mantém extras sem rótulo. A taxa de `mustNotPost` mede quantos erros conhecidos
reaparecem. Nenhuma dessas medidas isoladas responde quantos comentários estão certos em produção.
O [peer recall](../../apps/api/ember/quality.ts#L209) ainda aceita alguns `dismissed` sem voto, inclusive
descartes de filtros sem nota do verificador. Convém separar descoberta interna de publicação também ali.

**Referências externas.** No [Validation Bench da Greptile](https://www.greptile.com/benchmarks), o fornecedor
reporta 73,8% de precisão para CodeRabbit CLI deep e 84,1% para Greptile v6 Base. O recall de bugs graves foi,
respectivamente, 11,9% e 69,8%. São 168 PRs escolhidos por conterem falhas graves conhecidas e uma avaliação
com juízes de IA. A amostra e o critério diferem dos nossos. Para uma comparação independente do nosso histórico,
o [ReviewBench do GitHub](https://github.blog/ai-and-ml/github-copilot/reviewbench-an-open-benchmark-for-ai-code-review/)
oferece 219 PRs, avaliação de achados além da referência e separação entre detecção e mudanças realizadas pelos
autores. O Prunae não foi executado nesses benchmarks neste estudo.

## 4. Plano de ação

### P0 · Tornar a métrica confiável

1. Registrar no sucesso de publicação um identificador imutável do achado, rodada, grupo e canal
   (`inline` ou `summary`). Separar decisões internas, voto explícito, estado da conversa, correção verificada
   e retratação. Não depender só de `githubCommentId`. Resumos e falhas na leitura de IDs podem não tê-lo.
   Impedir que desfazer uma rejeição num resumo volte a classificá-lo como rascunho.
2. Exibir **aprovação entre votos** = úteis / (úteis + rejeitados), **cobertura de feedback** = votados /
   publicados, **correções verificadas** / publicados e **cobertura de revisão** = PRs com análise útil /
   PRs elegíveis. Mostrar numerador, denominador, pendentes e janela. Sem votos, mostrar “sem avaliação”.
   Contar um voto por unidade avaliada. Uma reação à thread não implica votos individuais para todo o grupo.
   Reservar “precisão” para auditoria de validade. Separar uma retratação de uma correção real.
3. Versionar os contadores por review. Recalcular os dois períodos de sete dias primeiro, em lotes idempotentes
   por organização, e depois o restante. O [backfill atual](../../apps/api/ember/rollups.ts#L91) pula linhas já
   preenchidas. Não misturar versões nem esconder leitura parcial ao alcançar 8.000 reviews ou o orçamento de
   4.000 achados legados. Para o histórico, cruzar `findingsPosted`, estado, feedback e rastros de publicação
   disponíveis. Marcar casos ambíguos como desconhecidos. Há feedback até em rascunhos e o resumo pode ter
   sido publicado sem comentário inline. Não inferir publicação de uma rejeição isolada.
4. Validar em paralelo com os mesmos IDs e relógio. Conferir por etapa o destino de cada linha e reconciliar
   contadores novos com dados brutos. Testar filtros sem publicação, 1 voto útil + 1 rejeição + 100 descartes
   (50%), resolução sem voto, retratação, agrupamento, falha de publicação, reabertura, voto alterado,
   limites de janela e repetição da migração. Não atualizar só o teste que hoje consagra o erro.

### P1 · Recuperar cobertura e reduzir ruído

| Prioridade e evidência | Experimento isolado | Como saber se ajudou |
|---|---|---|
| Cota, 11 PRs sem análise útil | Confirmar se o fallback configurado tinha saldo e suportava o modelo. Alertar quando não houver rota e recuperar só a última revisão elegível após normalização | PRs com cobertura útil, arquivos omitidos, tempo até recuperação e custo |
| Alegações de Git, CLI e ciclo de vida React, #125–126 | Para hipóteses dependentes de contrato, pedir ao verificador uma tentativa de refutação com o chamador, o pai do componente ou um teste existente. Exigir que a evidência sustente o resultado descrito | Falsos alertas por PR, recall de bugs de contrato, custo e latência p90 |
| Repetições, #88 e #125 | Comparar causas já confirmadas no mesmo símbolo, inclusive em nova rodada. Reunir apenas se gatilho, efeito e correção coincidirem. Manter casos independentes próximos | Repetições visíveis por PR e defeitos distintos indevidamente unidos |
| 11 inconclusivos no resumo | Auditar um sorteio de resumos com o mesmo rigor dos inline e permitir feedback por item. Preservar o resumo como canal | Cobertura de avaliação por canal e correções correspondentes |
| Candidatos limitados no #125 | Reavaliar em modo sombra os descartes por teto e uma amostra de refutações. Medir o estágio da perda antes de mudar o número de passes | Recall no rascunho, após filtros e após verificação, custo por bug adicional |

O [caso controlado da CLI](../EVAL.md#planted-defects) já documenta quatro perdas em cinco tentativas
antes do verificador. Para esse tipo de falha, comparar uma passagem direcionada a ordem, índices e limites
com a configuração vigente. Elevar a confiança mínima do verificador não recupera rascunhos que nunca surgiram.

### P2 · Comparação controlada e decisão de lançamento

- Congelar SHA, configuração, modelo, contexto e versão do avaliador. Rodar A e B nos mesmos PRs, três repetições
  por configuração, uma alteração por vez. Usar os 76 casos para regressão, mantendo os PRs de sombra de
  [EVAL](../EVAL.md#dataset) fora do ajuste. Os 46 PRs desta investigação já orientaram hipóteses. Reservar uma
  coorte futura inédita para decidir o lançamento, incluindo PRs sem defeito e sem comentário.
- Sortear PRs por repositório, tamanho e linguagem antes de ver os resultados. Usar o mesmo commit e oportunidade
  de revisão para cada bot. Remover a identidade do bot, unificar causas e pedir a dois avaliadores que classifiquem
  validade, impacto e ação possível, resolvendo divergências. Julgar também achados novos e inspecionar misses com
  correções posteriores. Reações ou ausência de mudança não substituem essa leitura.
- Medir precisão por causa única julgada, recall sobre referência comum, falsos alertas e repetições por PR,
  cobertura, custo por PR e latência p90. Mostrar incerteza e inconclusivos. Agregar repetições dentro de cada PR
  e reamostrar PRs inteiros de forma pareada para um intervalo de 95%. Reportar falhas de execução separadamente
  e incluir as perdas no recall operacional. Não premiar silêncio.
- **Critério proposto**, a calibrar com a equipe, para uma mudança de precisão. Promover em teste gradual se
  o limite inferior de 95% do ganho de precisão for positivo, o de recall não cair além de 3 pontos percentuais,
  o custo e a latência p90 não subirem mais de 10% e os casos críticos conhecidos continuarem cobertos.
  Se a amostra não distinguir o ganho, ampliar o teste. Não escolher o vencedor pelo painel atual.

## Reprodução

### Validação das mudanças

| Caso | Resultado observado localmente |
|---|---|
| Uma avaliação útil, uma rejeição e cem descartes internos | 1 de 2 votos úteis. Sem votos a taxa fica indisponível. |
| Migração com 353 arquivos e 391.723 bytes de diff | Patches derivados do Git local, 353 arquivos reconstruídos, 348 elegíveis, cinco filtrados, seis partes. O teste termina antes de enviar conteúdo a um modelo. |
| Comparação com 300 arquivos e resposta 406 no diff do PR | O teste de integração lê quatro páginas simuladas, incluindo o arquivo 301, e registra a mudança de escopo. |
| Cota esgotada e restabelecida | O teste ignora a revisão se o commit mudou. Dois disparos para o mesmo commit iniciam uma única retomada. |
| Comparação offline com teto de 25 e de 50 candidatos | 76 casos, três repetições por configuração, 456 execuções sem falha com o simulador. O simulador conhece os rótulos. Os resultados servem para testar o procedimento. |

Após implantar, conferir os dois períodos do painel no mesmo instante por organização. Para uma amostra de
rodadas, reconciliar publicações inline e de resumo com os comentários do GitHub, conferir os votos mais recentes
e comparar a soma bruta com os contadores de versão 2. Investigar casos sem evidência de publicação em separado.
Conferir o saldo e a rota alternativa dos provedores na tela de endpoints. Medir quantos PRs recuperaram arquivos,
quantos continuaram parciais e o custo das retomadas. A decisão de qualidade ainda depende da coorte independente
descrita em P2.

### Comandos locais

Na raiz do repositório, com dependências instaladas, executar os comandos abaixo. O primeiro confere as
contagens e roda as simulações com o código do checkout. O segundo resume os rótulos históricos. Ambos são
locais. A interpretação manual está no [anexo](audit.md). O primeiro comando simula a fórmula histórica
e confere o cálculo atual tanto pelas linhas brutas quanto pelos contadores da revisão.

```sh
bun apps/api/eval/precision-study.ts
bun run eval stats
```
