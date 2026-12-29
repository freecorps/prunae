# Evidência dos 32 achados publicados

[Estudo e limitações](README.md) · [Dados das 71 rodadas](reviews.csv)

Cada linha abaixo corresponde a uma rodada com pelo menos um achado novo. O link abre o PR para conferir o
relatório e as respostas. Os horários são UTC, como no CSV. Para verificar uma mudança localmente, use
`git show <sha> -- <caminho>` com a revisão citada. Os horários de publicação são do GitHub, e os códigos
da coluna `audit` foram atribuídos neste estudo. Os comentários não foram armazenados.

- **C** — O código posterior atende à alegação central. Vale um ponto por causa corrigida. Nem toda frase do
  comentário precisa estar certa, e a correspondência não demonstra que o bot motivou a mudança.
- **R** — A alegação como escrita é contradita pelo código, por um teste ou por execução direta.
- **D** — Outra ocorrência da mesma causa no PR, ainda que o texto ou a rodada mude. A segunda menção não
  recebe crédito adicional e não é automaticamente uma alegação falsa.
- **U** — Evidência insuficiente, texto truncado, decisão de projeto ou mudança que só resolve uma questão
  relacionada. A ausência de um commit não prova erro do bot.

A ordem é inline primeiro, depois resumo. A barra separa os canais. Um traço indica canal vazio.

| PR e hora | Inline / resumo | Evidência por item, na ordem dos códigos |
|---|---|---|
| [#88](https://github.com/freecorps/prunae/pull/88) 15:25 | CD / — | Em `f92faf6`, a falha de uma chamada passa a ser debitada ao endpoint daquela tentativa, mesmo quando outra chamada muda a rota. Os dois comentários descrevem a mesma atribuição de custo. O segundo tem um exemplo menos preciso, mas aponta para o mesmo lançamento. |
| [#89](https://github.com/freecorps/prunae/pull/89) 15:26 | — / C | `ca897ca` registra `queuedMs` também quando a chamada termina em erro. |
| [#89](https://github.com/freecorps/prunae/pull/89) 15:36 | — / U | A última tentativa bem-sucedida fornece o tempo registrado. Falta estabelecer se a métrica deve somar esperas de tentativas intermediárias recusadas. |
| [#92](https://github.com/freecorps/prunae/pull/92) 15:36 | C / U | `289c97e` elimina o corte no meio dos achados de um review. O segundo item envolve a hora de uma consulta retroativa. A agregação horária é intencional e a descrição publicada está truncada. |
| [#92](https://github.com/freecorps/prunae/pull/92) 15:42 | — / U | A leitura de custos tem limite ao usar linhas individuais. Não foi estabelecido se o caso extremo invalida a garantia referente às bordas dos dias. |
| [#95](https://github.com/freecorps/prunae/pull/95) 16:03 | — / UU | Em `8c837c2`, erros antes da captura em `ci.analyze` dependem das tentativas do agendador. No segundo item, o parser textual restringe espaços, mas há outro caminho para anotações. Faltam os casos completos para determinar o efeito final. |
| [#97](https://github.com/freecorps/prunae/pull/97) 16:43 | — / U | Em `653211f` o teste de cobertura tem um caminho com espaços e outro com UTF-8 entre aspas. Não demonstra que a combinação ausente cause falha. |
| [#98](https://github.com/freecorps/prunae/pull/98) 18:50 | — / C | `6d4008e` tira do estado pendente a coleta de intenção de um review substituído ou desativado. |
| [#111](https://github.com/freecorps/prunae/pull/111) 22:45 | — / U | `7c991d1` conserva linhas quando falta explicação, mas continua a omiti-las quando o arquivo existe e a decisão do modelo foi sobreposta. O caso alegado e o corrigido diferem. |
| [#112](https://github.com/freecorps/prunae/pull/112) 22:46 | — / C | `79388c0` mantém a seleção enquanto a lista de reviews do repositório ainda está carregando e resolve o link quando a lista chega. |
| [#114](https://github.com/freecorps/prunae/pull/114) 23:31 | C / — | `00c4e43` exige dois achados confirmados para mesclar por semelhança textual. |
| [#125](https://github.com/freecorps/prunae/pull/125) 20:48 | CCC / U | `9fa7ef7` reutiliza uma revisão ainda em recebimento, verifica os dois nomes em renomeações e marca a cobertura como parcial quando o limite deixa itens sem verificação. O texto sobre o prazo da fila foi esclarecido, mas a edição não demonstra defeito no prazo. |
| [#126](https://github.com/freecorps/prunae/pull/126) 20:50 | R / C | `640d6ee` usa `git diff --cached` e já testa a exclusão de mudanças fora do índice. Mudar a base pode incluir commits do branch, sem incluir a árvore de trabalho. O autor contestou. `b4f75bc` corrige separadamente a aceitação de um status desconhecido como terminal. |
| [#125](https://github.com/freecorps/prunae/pull/125) 21:37 | D / UR | O alerta de recebimento repete o das 20:48 antes de `9fa7ef7`. Para arquivos novos, falta comprovar o caminho que produz linhas removidas num diff válido. Em `4463fc4`, `App.tsx` já remonta `Workspace` pela chave de usuário e organização, invalidando a premissa de que o gerenciador mantém a mesma instância. |
| [#126](https://github.com/freecorps/prunae/pull/126) 21:46 | — / R | Em `b4f75bc`, o tratamento de erro procura o argumento literal `--json`. Os dois exemplos publicados preveem saídas invertidas. Há espaço para discutir a política de erros de argumentos inválidos. |
| [#132](https://github.com/freecorps/prunae/pull/132) 22:59 | — / C | O PR seguinte, `5371a50` (#133), exige o booleano `true` para dispensar a origem de um caso plantado. |
| [#137](https://github.com/freecorps/prunae/pull/137) 15:25 | — / U | A linha inicial continua visível e o fim de intervalos longos pode ser cortado. `ea4f209` explicita essa opção. O título e a explicação truncada dão ênfases diferentes. |
| [#137](https://github.com/freecorps/prunae/pull/137) 15:34 | CC / — | `d754fc9` protege trechos sem os dois marcadores e trata separadamente o trecho com fim presente e início ausente. São dois caminhos de máscara distintos. |
| [#137](https://github.com/freecorps/prunae/pull/137) 15:41 | — / CCU | `c6f2127` restringe a máscara para preservar código comum e cobre o trecho com uma linha longa e outra curta. O teste também mudou de linha 10 para 13, mas a margem anterior de quatro linhas já incluía a linha 13. A mudança de posição não prova que o teste anterior passava pelo motivo alegado. |
| [#139](https://github.com/freecorps/prunae/pull/139) 16:29 | — / C | `da33e4a` remove a promessa de nova tentativa de aprovação do check quando a postagem do review falhou. |

## Verificações específicas

No checkout analisado, os 13 testes da CLI passaram, incluindo os casos com Git real de
[`--staged` e `--staged --base`](../../packages/cli/test/cli.test.ts#L84). Os dois comandos inválidos
abaixo terminam antes de enviar um diff. Ambos retornam código 2. O primeiro escreve texto de erro e o
segundo, um objeto JSON. Essa ordem contradiz o alerta do #126.

```sh
bun run --filter '@freecorps/prunae-cli' test
node packages/cli/dist/prunae.mjs review --json=false
node packages/cli/dist/prunae.mjs review -- --json
```

A decisão sobre #88 e #125 usa causa e correção como unidade. A decisão sobre #137 separa caminhos de código
diferentes corrigidos juntos. Uma segunda leitura independente seria necessária para transformar essas
classificações em um conjunto de referência. O CSV mantém as contagens publicadas separadas do julgamento.
