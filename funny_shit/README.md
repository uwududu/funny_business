# Smart Semicolon & Trim

Extensão leve para o VS Code focada em produtividade ao digitar código: insira `;` no final da linha com um único atalho sem tirar as mãos da posição de digitação e mantenha seus arquivos livres de espaços em branco sobrando.

## Recursos

- **Inserir `;` no final da linha (`Alt+;`)**: adiciona `;` ao término da linha atual (ou move o cursor até o fim caso a linha já termine com `;`), preservando a fluidez em múltiplos cursores.
- **Limpeza de espaços no fim da linha**: remova espaços e tabulações sobrando no arquivo atual pelo comando ou automaticamente ao salvar.
- **Normalização de pontuação ASCII**: comando dedicado para padronizar caracteres de pontuação não-ASCII em arquivos colados de documentos ou páginas web.

## Comandos (`Ctrl+Shift+P`)

- `Smart Semicolon: Inserir ';' no final da linha` (`Alt+;`)
- `Smart Semicolon: Limpar espaços no final das linhas`
- `Smart Semicolon: Normalizar pontuação para ASCII`
- `Smart Semicolon: Ativar / Desativar`

## Configurações

| Configuração | Padrão | Descrição |
| --- | --- | --- |
| `smartSemicolon.enabled` | `true` | Ativa ou desativa a extensão. |
| `smartSemicolon.trimWhitespaceOnSave` | `false` | Remove espaços extras no final das linhas automaticamente ao salvar. |
| `smartSemicolon.languages` | `[]` | Lista opcional de linguagens onde a extensão atua. Vazio aplica a todas. |
| `smartSemicolon.parserSensitivity` | `0.15` | Sensibilidade da análise incremental de pontuação em segundo plano (`0.0` a `1.0`). |
| `smartSemicolon.analysisDelayMs` | `1500` | Atraso máximo em milissegundos para o analisador incremental processar a linha atual. |

## Como usar em desenvolvimento

1. Abra esta pasta no VS Code e pressione **`F5`** para abrir o *Extension Development Host*.
2. Ou execute dentro da pasta da extensão:
   ```powershell
   code --extensionDevelopmentPath="."
   ```

## Instalação local

Dentro da pasta da extensão, execute:

```powershell
Copy-Item -Recurse . "$env:USERPROFILE\.vscode\extensions\devtools-utils.smart-semicolon-trim-0.2.0"
```

Depois reinicie o VS Code ou execute **Developer: Reload Window**.
