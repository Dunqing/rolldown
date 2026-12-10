use oxc::allocator::{GetAllocator, TakeIn};
use oxc::ast::ast::Str;
use oxc::{
  allocator::IntoIn,
  ast::ast::{
    self, BindingIdentifier, ExportDefaultDeclarationKind, Expression, IdentifierName,
    ObjectPropertyKind, Statement,
  },
  semantic::{IsGlobalReference, Scoping, SymbolId},
  span::{SPAN, Span},
};

use oxc::ast::builder::{AstBuilder, GetAstBuilder};
use rolldown_common::{
  ExternalModule, ImportRecordIdx, ImportRecordMeta, IndexModules, Module, ModuleIdx, NormalModule,
  is_lazy_proxy,
};
use rolldown_ecmascript::CJS_REQUIRE_REF_STR;
use rolldown_ecmascript_utils::{
  ExpressionExt, ExpressionFactoryExt as _, ObjectPropertyKindFactoryExt as _,
  StatementFactoryExt as _,
};
use rolldown_utils::{
  ecmascript::{is_validate_identifier_name, property_access_str},
  indexmap::{FxIndexMap, FxIndexSet},
};
use rustc_hash::FxHashMap;
use std::fmt::Write as _;

use crate::hmr::utils::{HmrAstBuilder, MODULE_EXPORTS_NAME_FOR_ESM, create_request_lazy_call};

pub struct HmrAstFinalizer<'me, 'ast> {
  // Outside input
  pub ast_builder: AstBuilder<'ast>,
  pub modules: &'me IndexModules,
  pub module: &'me NormalModule,
  pub use_pife_for_module_wrappers: bool,
  /// `experimental.devMode.moduleRunner`: externals go through the runtime registry and
  /// `import.meta` is created per module. See internal-docs/module-runner/design.md.
  pub module_runner: bool,
  /// `experimental.devMode.lazyEvaluation` (with `module_runner`).
  pub lazy_evaluation: bool,
  /// Memo of `is_deferrable`, for this render.
  pub deferrable: FxHashMap<ModuleIdx, bool>,
  /// The statements of every module, for `is_deferrable` when tree-shaking is off.
  pub stmt_infos: &'me crate::type_alias::IndexStmtInfos,

  // --- Internal state
  /// For
  ///
  /// ```js
  /// import foo, { bar } from './foo.js';
  /// ```
  ///
  /// , assuming `foo` and `bar` have symbol id `1` and `2`, we will store mapping like:
  ///
  /// - 1 => "import_foo_1.default"
  /// - 2 => "import_foo_1.bar"
  ///
  /// `import_foo_1` is the binding name we gonna used to generate code like
  ///
  /// ```js
  /// const import_foo_1 = __rolldown_runtime__.loadExports('./foo.js');
  /// ```
  pub import_bindings: FxHashMap<SymbolId, String>,
  pub exports: oxc::allocator::Vec<'ast, ObjectPropertyKind<'ast>>,
  pub re_export_all_dependencies: FxIndexSet<ModuleIdx>,
  pub dependencies: FxIndexSet<ModuleIdx>,
  pub generated_load_exports_stmts: FxHashMap<ModuleIdx, ast::Statement<'ast>>,
  pub generated_static_import_infos: FxHashMap<ModuleIdx, String>,
  // We need to store the static import statements for external separately, so we could put them outside of the `try` block.
  pub generated_static_import_stmts_from_external: FxIndexMap<ModuleIdx, ast::Statement<'ast>>,
  pub named_exports: FxHashMap<Str<'ast>, NamedExport>,
}

impl<'ast> HmrAstFinalizer<'_, 'ast> {
  pub fn handle_top_level_stmt(
    &mut self,
    program_body: &mut oxc::allocator::Vec<'ast, ast::Statement<'ast>>,
    node: ast::Statement<'ast>,
    scoping: &Scoping,
  ) {
    match node {
      ast::Statement::ImportDeclaration(import_decl) => {
        // Transform
        // ```js
        // import foo, { bar } from './foo.js';
        // console.log(foo, bar);
        // ```
        // to
        // ```js
        // const import_foo = __rolldown_runtime__.loadExports('./foo.js');
        // console.log(import_foo.default, import_foo.bar);
        // ```
        let rec_id = self.module.imports[&import_decl.node_id()];
        let rec = &self.module.import_records[rec_id];
        let Some(importee_idx) = rec.resolved_module else { return };
        let importee = &self.modules[importee_idx];
        self.dependencies.insert(importee_idx);
        let binding_name = self.ensure_static_import_info(importee_idx, rec_id).to_string();
        import_decl.specifiers.as_ref().inspect(|specifiers| {
          specifiers.iter().for_each(|spec| match spec {
            ast::ImportDeclarationSpecifier::ImportSpecifier(import_specifier) => {
              self.import_bindings.insert(
                import_specifier.local.symbol_id(),
                property_access_str(&binding_name, &import_specifier.imported.name()),
              );
            }
            ast::ImportDeclarationSpecifier::ImportDefaultSpecifier(import_default_specifier) => {
              self.import_bindings.insert(
                import_default_specifier.local.symbol_id(),
                format!("{binding_name}.default"),
              );
            }
            ast::ImportDeclarationSpecifier::ImportNamespaceSpecifier(
              import_namespace_specifier,
            ) => {
              self
                .import_bindings
                .insert(import_namespace_specifier.local.symbol_id(), binding_name.clone());
            }
          });
        });
        self.record_importee_binding(importee, &binding_name, import_decl.span);
      }
      ast::Statement::ExportFromDeclaration(decl) => {
        // export {} from '...'
        let rec_id = self.module.imports[&decl.node_id()];
        let rec = &self.module.import_records[rec_id];
        let Some(importee_idx) = rec.resolved_module else { return };
        let importee = &self.modules[importee_idx];
        self.dependencies.insert(importee_idx);
        let binding_name = self.ensure_static_import_info(importee_idx, rec_id).to_string();
        self.exports.extend(decl.specifiers.iter().map(|specifier| {
          ObjectPropertyKind::new_lazy_export_property(
            &specifier.exported.name(),
            match &specifier.local {
              ast::ModuleExportName::IdentifierName(ident) => {
                Expression::new_static_member_expression(
                  SPAN,
                  Expression::new_id_ref_expr(SPAN, &binding_name, &self.ast_builder),
                  ast::IdentifierName::new(SPAN, ident.name, &self.ast_builder),
                  false,
                  &self.ast_builder,
                )
              }
              ast::ModuleExportName::StringLiteral(str) => {
                Expression::new_computed_member_expression(
                  SPAN,
                  Expression::new_id_ref_expr(SPAN, &binding_name, &self.ast_builder),
                  ast::Expression::new_string_literal(SPAN, str.value, None, &self.ast_builder),
                  false,
                  &self.ast_builder,
                )
              }
              ast::ModuleExportName::IdentifierReference(_) => {
                unreachable!(
                  "ModuleExportName IdentifierReference is invalid in ExportFromDeclaration"
                )
              }
            },
            matches!(specifier.exported, ast::ModuleExportName::StringLiteral(_)),
            &self.ast_builder,
          )
        }));
        self.record_importee_binding(importee, &binding_name, decl.span);
      }
      ast::Statement::ExportDeclaration(decl) => {
        let declaration = decl.unbox().declaration;
        match &declaration {
          ast::Declaration::VariableDeclaration(var_decl) => {
            // export var foo = 1
            // export var { foo, bar } = { foo: 1, bar: 2 }
            self.exports.extend(var_decl.declarations.iter().flat_map(|decl| {
              decl.id.get_binding_identifiers().into_iter().map(|ident| {
                ObjectPropertyKind::new_lazy_export_property(
                  ident.name.as_str(),
                  Expression::new_identifier(SPAN, ident.name, &self.ast_builder),
                  false,
                  &self.ast_builder,
                )
              })
            }));
          }
          ast::Declaration::FunctionDeclaration(fn_decl) => {
            // export function foo() {}
            let id = fn_decl.id.as_ref().unwrap().name;
            self.exports.push(ObjectPropertyKind::new_lazy_export_property(
              id.as_str(),
              Expression::new_identifier(SPAN, id, &self.ast_builder),
              false,
              &self.ast_builder,
            ));
          }
          ast::Declaration::ClassDeclaration(cls_decl) => {
            // export class Foo {}
            let id = cls_decl.id.as_ref().unwrap().name;
            self.exports.push(ObjectPropertyKind::new_lazy_export_property(
              id.as_str(),
              Expression::new_identifier(SPAN, id, &self.ast_builder),
              false,
              &self.ast_builder,
            ));
          }
          _ => unreachable!("doesn't support ts now"),
        }
        program_body.push(ast::Statement::from(declaration));
      }
      ast::Statement::ExportNamedDeclaration(decl) => {
        // export { foo, bar as bar2 }
        decl.specifiers.iter().for_each(|specifier| {
          if let Some(symbol_id) = scoping.get_root_binding(specifier.local.name().into()) {
            self
              .named_exports
              .insert(specifier.exported.name(), NamedExport { local_binding: symbol_id });
          } else {
            // TODO: export undefined variable
          }
        });
      }
      ast::Statement::ExportDefaultDeclaration(decl) => match decl.unbox().declaration {
        ast::ExportDefaultDeclarationKind::FunctionDeclaration(mut function) => {
          if let Some(id) = &function.id {
            self.exports.push(ObjectPropertyKind::new_lazy_export_property(
              "default",
              Expression::new_identifier(SPAN, id.name, &self.ast_builder),
              false,
              &self.ast_builder,
            ));
          } else {
            function.id = Some(BindingIdentifier::new(SPAN, "__rolldown_default__", self));
            self.exports.push(ObjectPropertyKind::new_lazy_export_property(
              "default",
              Expression::new_identifier(SPAN, "__rolldown_default__", &self.ast_builder),
              false,
              &self.ast_builder,
            ));
          }
          program_body.push(ast::Statement::FunctionDeclaration(function));
        }
        ast::ExportDefaultDeclarationKind::ClassDeclaration(mut class) => {
          if let Some(id) = &class.id {
            self.exports.push(ObjectPropertyKind::new_lazy_export_property(
              "default",
              Expression::new_identifier(SPAN, id.name, &self.ast_builder),
              false,
              &self.ast_builder,
            ));
          } else {
            class.id = Some(BindingIdentifier::new(SPAN, "__rolldown_default__", self));
            self.exports.push(ObjectPropertyKind::new_lazy_export_property(
              "default",
              Expression::new_identifier(SPAN, "__rolldown_default__", &self.ast_builder),
              false,
              &self.ast_builder,
            ));
          }
          program_body.push(ast::Statement::ClassDeclaration(class));
        }
        expr @ ast::match_expression!(ExportDefaultDeclarationKind) => {
          let expr = expr.into_expression();
          // Transform `export default [expression]` => `var __rolldown_default__ = [expression]`
          program_body.push(Statement::new_var_decl("__rolldown_default__", expr, self));
          self.exports.push(ObjectPropertyKind::new_lazy_export_property(
            "default",
            Expression::new_identifier(SPAN, "__rolldown_default__", &self.ast_builder),
            false,
            &self.ast_builder,
          ));
        }
        _ => {
          unreachable!("Unexpected export default declaration kind");
        }
      },
      ast::Statement::ExportAllDeclaration(export_all_decl) => {
        let rec_id = self.module.imports[&export_all_decl.node_id()];
        let rec = &self.module.import_records[rec_id];
        let Some(importee_idx) = rec.resolved_module else { return };
        let importee = &self.modules[importee_idx];
        self.dependencies.insert(importee_idx);
        let binding_name = self.ensure_static_import_info(importee_idx, rec_id).to_string();
        // Only two of the three `export *` shapes refer to the importee binding by name:
        //
        //   export * from './dep.js'          // no binding. The copy, emitted in `exit_program`
        //                                     // before the body, reads `loadExports("dep.js")`
        //                                     // inline - a `var` here would be declared too late.
        //   export * from 'node:util'         // `__reExport(exports, import_node_util_24)`, where
        //                                     // the hoisted `import * as import_node_util_24` is
        //                                     // registered by this call.
        //   export * as ns from './dep.js'    // `ns: () => import_dep_20`.
        if export_all_decl.exported.is_some() || matches!(importee, Module::External(_)) {
          self.record_importee_binding(importee, &binding_name, export_all_decl.span);
        }
        if let Some(exported) = &export_all_decl.exported {
          // `export * as ns from './dep.js'` binds the importee's namespace object to a
          // single export name. It must not go through `__reExport`, which copies the
          // importee's own exports onto this module - that is `export * from './dep.js'`,
          // a different statement that happens to share this AST node.
          let exported_name = exported.name();
          self.exports.push(ObjectPropertyKind::new_lazy_export_property(
            &exported_name,
            Expression::new_id_ref_expr(SPAN, &binding_name, &self.ast_builder),
            !is_validate_identifier_name(&exported_name),
            &self.ast_builder,
          ));
        } else {
          self.re_export_all_dependencies.insert(importee_idx);
        }
      }
      // Every other statement is kept as-is. That's ordinary statements, which need no
      // rewriting, and also the TypeScript module declarations (`export =`, `export as
      // namespace`), which rolldown should have pre-processed away already - if one reaches
      // here something went wrong upstream, and keeping it beats panicking.
      node => {
        program_body.push(node);
      }
    }
  }

  pub fn ensure_static_import_info(
    &mut self,
    importee_idx: ModuleIdx,
    rec_id: ImportRecordIdx,
  ) -> &str {
    self.generated_static_import_infos.entry(importee_idx).or_insert_with(|| {
      hmr_import_binding_name(self.module.stable_id.as_str(), &self.modules[importee_idx], rec_id)
    })
  }

  pub fn module_exports_name(&self) -> &'static str {
    if self.module.exports_kind.is_commonjs() {
      "module.exports"
    } else {
      MODULE_EXPORTS_NAME_FOR_ESM
    }
  }

  pub fn generate_runtime_module_register_for_hmr(
    &mut self,
    scoping: &Scoping,
  ) -> Vec<ast::Statement<'ast>> {
    let mut ret = vec![];
    if self.module.exports_kind == rolldown_common::ExportsKind::Esm {
      let binding_name_for_namespace_object_ref = self.module_exports_name();

      ret.extend(self.generate_declaration_of_module_namespace_object(
        binding_name_for_namespace_object_ref,
        scoping,
      ));
    }
    ret.push(self.create_register_module_stmt());

    ret
  }

  pub fn rewrite_hot_accept_call_deps(&self, call_expr: &mut ast::CallExpression<'ast>) {
    crate::hmr::utils::rewrite_hot_accept_deps(
      call_expr,
      self.module,
      self.modules,
      &self.ast_builder,
    );
  }

  pub fn rewrite_import_meta_hot(&self, expr: &mut ast::Expression<'ast>) {
    if expr.is_import_meta_hot() {
      let hot_name = format!("hot_{}", self.module.repr_name);
      *expr = Expression::new_id_ref_expr(SPAN, &hot_name, self);
    }
  }

  /// Bind the importee's namespace object to `binding_name`, whatever brought the importee in -
  /// a plain import or any of the three re-export forms. All of them read the binding the same
  /// way afterwards, so they must all obtain it the same way.
  ///
  /// Only normal modules can come from the dev runtime registry: it holds the modules this build
  /// wrapped, and an external is by definition not one of them. `loadExports` on an external id
  /// finds nothing, warns, and returns `{}` - so an external has to keep a real import statement
  /// and let the host resolve it. That statement goes to
  /// `generated_static_import_stmts_from_external`, which is emitted outside the wrapper.
  fn record_importee_binding(&mut self, importee: &Module, binding_name: &str, span: Span) {
    match importee {
      Module::Normal(importee) => self.create_load_exports_call_stmt(importee, binding_name, span),
      Module::External(importee) if self.module_runner => {
        self.create_load_external_stmts(importee, binding_name, span);
      }
      Module::External(importee) => {
        self.create_static_import_stmt_from_external_module(importee, binding_name, span);
      }
    }
  }

  /// Module runner mode: an external is loaded by the runtime before the payload's factories
  /// run (`await __rolldown_runtime__.loadExternal(id)` at the payload top level), and the
  /// factory reads it from the registry like any other module, at the position of its import.
  /// So a runner can replace an external (a mock) the same way it replaces a bundled module.
  fn create_load_external_stmts(
    &mut self,
    importee: &ExternalModule,
    binding_name: &str,
    span: Span,
  ) {
    if self.generated_load_exports_stmts.contains_key(&importee.idx) {
      return;
    }
    let id = importee.id.as_str();
    // var [binding_name] = __rolldown_runtime__.loadExports(__rolldown_runtime__.externalKey(id, __rolldown_module_id__));
    let call_expr = Expression::new_call_with_arg(
      Expression::new_member_access_expr("__rolldown_runtime__", "loadExports", self),
      self.make_external_key_call(id),
      false,
      self,
    );
    let stmt = Statement::new_variable_declaration(
      span,
      ast::VariableDeclarationKind::Var,
      [ast::VariableDeclarator::new(
        SPAN,
        ast::BindingPattern::new_binding_identifier(
          SPAN,
          Str::from_str_in(binding_name, self),
          self,
        ),
        None,
        Some(call_expr),
        false,
        self,
      )],
      false,
      self,
    );
    self.generated_load_exports_stmts.insert(importee.idx, stmt);
    if !self.generated_static_import_stmts_from_external.contains_key(&importee.idx) {
      // The importer goes along: a bare external resolves from the module that imports it, as
      // in Node, not from the payload or the root.
      let importer = ast::Expression::new_string_literal(
        SPAN,
        Str::from_str_in(&self.module.stable_id, self),
        None,
        self,
      );
      let preload = self.make_runtime_call_with_id_and_arg("loadExternal", id, importer);
      let preload = ast::Expression::new_await_expression(SPAN, preload, self);
      self
        .generated_static_import_stmts_from_external
        .insert(importee.idx, ast::Statement::new_expression_statement(SPAN, preload, self));
    }
  }

  /// Lazy evaluation: whether an import of `start` may leave it to run on first use. See
  /// `is_deferrable`.
  pub fn is_deferrable(&mut self, start: ModuleIdx) -> bool {
    if !(self.lazy_evaluation && self.module_runner) {
      return false;
    }
    is_deferrable(self.modules, self.stmt_infos, &mut self.deferrable, start)
  }

  /// `__rolldown_runtime__.<method>("<id>")`
  pub fn make_runtime_call_with_id(&self, method: &str, id: &str) -> ast::Expression<'ast> {
    Expression::new_call_with_arg(
      Expression::new_member_access_expr("__rolldown_runtime__", method, self),
      ast::Expression::new_string_literal(SPAN, Str::from_str_in(id, self), None, self),
      false,
      self,
    )
  }

  /// `__rolldown_runtime__.<method>("<id>", <arg>)`
  pub fn make_runtime_call_with_id_and_arg(
    &self,
    method: &str,
    id: &str,
    arg: ast::Expression<'ast>,
  ) -> ast::Expression<'ast> {
    ast::Expression::new_call_expression(
      SPAN,
      Expression::new_member_access_expr("__rolldown_runtime__", method, self),
      None,
      oxc::allocator::Vec::from_array_in(
        [
          ast::Argument::from(ast::Expression::new_string_literal(
            SPAN,
            Str::from_str_in(id, self),
            None,
            self,
          )),
          ast::Argument::from(arg),
        ],
        self,
      ),
      false,
      self,
    )
  }

  /// Module runner mode: a read of the global `require`, `__filename` or `__dirname` becomes
  /// `__rolldown_runtime__.commonJsGlobal(__rolldown_module_id__, "<name>"[, flags])`, the
  /// module's own value, as in Node, not the payload's (which has none). Flags: `1` the module is
  /// an ES module (the runner decides whether it gets the value), `2` the read is `typeof <name>`
  /// (no `ReferenceError`). A `require(...)` call is left to `try_rewrite_require` and
  /// `rewrite_require_callee`. See internal-docs/module-runner/design.md, principle 8.
  pub fn rewrite_common_js_global(
    &self,
    it: &mut ast::Expression<'ast>,
    ctx: &oxc_traverse::TraverseCtx<'ast, ()>,
  ) -> bool {
    if !self.module_runner {
      return false;
    }
    let ast::Expression::Identifier(ident) = it else {
      return false;
    };
    let name = ident.name.as_str();
    if !matches!(name, "require" | "__filename" | "__dirname")
      || !ident.is_global_reference(ctx.scoping())
    {
      return false;
    }
    // `typeof (x)` too
    let parent = ctx.ancestors().find(|ancestor| {
      !matches!(ancestor, oxc_traverse::Ancestor::ParenthesizedExpressionExpression(_))
    });
    let is_typeof = match parent {
      Some(oxc_traverse::Ancestor::CallExpressionCallee(_)) if name == "require" => {
        return false;
      }
      Some(oxc_traverse::Ancestor::UnaryExpressionArgument(unary)) => {
        *unary.operator() == ast::UnaryOperator::Typeof
      }
      _ => false,
    };
    *it = self.make_common_js_global_call(name, is_typeof);
    true
  }

  /// Module runner mode: `require(...)` that `try_rewrite_require` left as it is (an external, a
  /// computed specifier) calls the module's own `require`. An assignment to `require`,
  /// `__filename` or `__dirname` is not rewritten (it throws in the strict payload).
  pub fn rewrite_require_callee(
    &self,
    it: &mut ast::Expression<'ast>,
    ctx: &oxc_traverse::TraverseCtx<'ast, ()>,
  ) {
    if !self.module_runner {
      return;
    }
    let call_expr = match it {
      ast::Expression::CallExpression(call_expr) => call_expr,
      // `require?.(...)`
      ast::Expression::ChainExpression(chain) => match &mut chain.expression {
        ast::ChainElement::CallExpression(call_expr) => call_expr,
        _ => return,
      },
      _ => return,
    };
    if call_expr
      .callee
      .as_identifier()
      .is_some_and(|id| id.name == CJS_REQUIRE_REF_STR && id.is_global_reference(ctx.scoping()))
    {
      call_expr.callee = self.make_common_js_global_call("require", false);
    }
  }

  fn make_common_js_global_call(&self, name: &str, is_typeof: bool) -> ast::Expression<'ast> {
    // A script (no ESM or CommonJS syntax) is CommonJS in Node unless its file says ESM.
    let is_esm = match self.module.exports_kind {
      rolldown_common::ExportsKind::Esm => true,
      rolldown_common::ExportsKind::CommonJs => false,
      rolldown_common::ExportsKind::None => self.module.ecma_view.def_format.is_esm(),
    };
    let flags = u8::from(is_esm) | (u8::from(is_typeof) << 1);
    let mut arguments = oxc::allocator::Vec::from_array_in(
      [
        ast::Argument::from(Expression::new_id_ref_expr(
          SPAN,
          crate::hmr::utils::MODULE_ID_PARAM_FOR_HMR,
          self,
        )),
        ast::Argument::from(ast::Expression::new_string_literal(
          SPAN,
          Str::from_str_in(name, self),
          None,
          self,
        )),
      ],
      self,
    );
    if flags != 0 {
      let raw = flags.to_string();
      arguments.push(ast::Argument::from(Expression::new_numeric_literal(
        SPAN,
        f64::from(flags),
        Some(Str::from_str_in(&raw, self)),
        self,
      )));
    }
    ast::Expression::new_call_expression(
      SPAN,
      Expression::new_member_access_expr("__rolldown_runtime__", "commonJsGlobal", self),
      None,
      arguments,
      false,
      self,
    )
  }

  /// The id the runtime registry knows a module by: the stable id of a bundled module, and in
  /// module runner mode the key the runtime gave the external when this module's payload loaded
  /// it (`externalKey`): a bare specifier may resolve to a different copy in another importer.
  fn registry_id_expr(&self, module: &Module) -> ast::Expression<'ast> {
    match module {
      Module::External(ext) if self.module_runner => self.make_external_key_call(ext.id.as_str()),
      _ => ast::Expression::new_string_literal(
        SPAN,
        Str::from_str_in(module.stable_id().as_ref(), self),
        None,
        self,
      ),
    }
  }

  /// Module runner mode: `__rolldown_runtime__.externalKey("<id>", __rolldown_module_id__)`, the
  /// registry key of the external `id` as this module imports it.
  fn make_external_key_call(&self, id: &str) -> ast::Expression<'ast> {
    let importer =
      Expression::new_id_ref_expr(SPAN, crate::hmr::utils::MODULE_ID_PARAM_FOR_HMR, self);
    self.make_runtime_call_with_id_and_arg("externalKey", id, importer)
  }

  /// Module runner mode: `import.meta` of this module, created by the runtime from the
  /// module id. `import.meta.hot` keeps its own rewrite.
  pub fn rewrite_import_meta_for_module_runner(&self, expr: &mut ast::Expression<'ast>) {
    if !self.module_runner {
      return;
    }
    if expr.is_import_meta() {
      *expr = ast::Expression::new_call_expression(
        SPAN,
        Expression::new_member_access_expr("__rolldown_runtime__", "importMeta", self),
        None,
        [ast::Argument::from(Expression::new_id_ref_expr(
          SPAN,
          crate::hmr::utils::MODULE_ID_PARAM_FOR_HMR,
          self,
        ))],
        false,
        self,
      );
    }
  }

  /// Takes a `&NormalModule` rather than a `&Module` on purpose: asking the registry for an
  /// external is the defect this pairing exists to prevent, so it should not be expressible.
  fn create_load_exports_call_stmt(
    &mut self,
    importee: &NormalModule,
    binding_name: &str,
    span: Span,
  ) {
    if self.generated_load_exports_stmts.contains_key(&importee.idx) {
      return;
    }

    // Use stable module ID for consistent runtime lookup
    let id = importee.stable_id.as_ref();
    let interop = self.module.interop(importee);
    if interop.is_none() && self.is_deferrable(importee.idx) {
      // var [binding_name] = __rolldown_runtime__.lazyExports(id);
      // The module runs when one of its exports is first read. See `is_deferrable`.
      let call_expr = self.make_runtime_call_with_id("lazyExports", id);
      let stmt = Statement::new_variable_declaration(
        span,
        ast::VariableDeclarationKind::Var,
        [ast::VariableDeclarator::new(
          SPAN,
          ast::BindingPattern::new_binding_identifier(
            SPAN,
            Str::from_str_in(binding_name, self),
            self,
          ),
          None,
          Some(call_expr),
          false,
          self,
        )],
        false,
        self,
      );
      self.generated_load_exports_stmts.insert(importee.idx, stmt);
      return;
    }
    let call_expr = Expression::new_call_with_arg(
      Expression::new_member_access_expr("__rolldown_runtime__", "loadExports", self),
      ast::Expression::new_string_literal(SPAN, Str::from_str_in(id, self), None, self),
      false,
      self,
    );

    // var [binding_name] = [__toESM-wrapped loadExports call];
    let stmt = Statement::new_variable_declaration(
      span,
      ast::VariableDeclarationKind::Var,
      [ast::VariableDeclarator::new(
        SPAN,
        ast::BindingPattern::new_binding_identifier(
          SPAN,
          Str::from_str_in(binding_name, self),
          self,
        ),
        None,
        Some(Expression::new_to_esm_call_with_interop(
          "__rolldown_runtime__.__toESM",
          call_expr,
          interop,
          self,
        )),
        false,
        self,
      )],
      false,
      self,
    );
    self.generated_load_exports_stmts.insert(importee.idx, stmt);
  }

  fn create_static_import_stmt_from_external_module(
    &mut self,
    importee: &ExternalModule,
    binding_name: &str,
    _span: Span,
  ) {
    if self.generated_static_import_stmts_from_external.contains_key(&importee.idx) {
      return;
    }

    let module_request = &importee.id;

    // import * as [binding_name] from 'external';
    let stmt = Statement::new_import_star_stmt(module_request, binding_name, self);

    self.generated_static_import_stmts_from_external.insert(importee.idx, stmt);
  }

  /// `__rolldown_runtime__.__reExport(<this module's exports>, <the importee's namespace>)` for one `export * from`
  pub fn create_re_export_call_stmt(&self, importee: &Module) -> Statement<'ast> {
    let source = match importee {
      Module::Normal(importee) => {
        let load_exports_call = Expression::new_call_with_arg(
          Expression::new_member_access_expr("__rolldown_runtime__", "loadExports", self),
          ast::Expression::new_string_literal(
            SPAN,
            Str::from_str_in(importee.stable_id.as_ref(), self),
            None,
            self,
          ),
          false,
          self,
        );
        Expression::new_to_esm_call_with_interop(
          "__rolldown_runtime__.__toESM",
          load_exports_call,
          self.module.interop(importee),
          self,
        )
      }
      Module::External(ext) if self.module_runner => Expression::new_call_with_arg(
        Expression::new_member_access_expr("__rolldown_runtime__", "loadExports", self),
        self.make_external_key_call(ext.id.as_str()),
        false,
        self,
      ),
      Module::External(_) => Expression::new_id_ref_expr(
        SPAN,
        &self.generated_static_import_infos[&importee.idx()],
        self,
      ),
    };

    let self_exports = self.module_exports_name();

    let call_expr = ast::Expression::new_call_expression(
      SPAN,
      Expression::new_member_access_expr("__rolldown_runtime__", "__reExport", self),
      None,
      oxc::allocator::Vec::from_iter_in(
        [
          ast::Argument::from(Expression::new_id_ref_expr(SPAN, self_exports, self)),
          ast::Argument::from(source),
        ],
        self,
      ),
      false,
      self,
    );

    ast::Statement::new_expression_statement(SPAN, call_expr, self)
  }

  fn generate_declaration_of_module_namespace_object(
    &mut self,
    binding_name_for_namespace_object_ref: &str,
    scoping: &Scoping,
  ) -> Vec<ast::Statement<'ast>> {
    // construct `{ prop_name: () => returned, ... }`
    let mut arg_obj_expr = ast::ObjectExpression::boxed(
      SPAN,
      oxc::allocator::Vec::with_capacity_in(self.exports.len(), self),
      self,
    );
    arg_obj_expr.properties.extend(self.exports.drain(..));
    arg_obj_expr.properties.extend(self.named_exports.iter().map(|(exported, named_export)| {
      let expr = if let Some(local_binding) = self.import_bindings.get(&named_export.local_binding)
      {
        Expression::new_id_ref_expr(SPAN, local_binding, self)
      } else {
        let name = scoping.symbol_name(named_export.local_binding);
        Expression::new_id_ref_expr(SPAN, name, self)
      };
      // Use computed property syntax for non-identifier export names (e.g., 'a-b')
      let computed = !is_validate_identifier_name(exported.as_str());
      ObjectPropertyKind::new_lazy_export_property(exported, expr, computed, self)
    }));

    // The call is `__exportAll({ prop_name: () => returned, ... })`. For a module with
    // `export * from`, the call is `__exportAll({ ... }, 2)`. `__exportAll` creates an object
    // that accepts no new properties. Later, `__reExport` adds the exports of each
    // `export * from` source to this object. The flag `2` keeps the object open (it accepts new
    // properties).
    // See internal-docs/runtime-helpers/implementation.md
    let obj_arg =
      ast::Argument::ObjectExpression(arg_obj_expr.into_in(self.ast_builder.allocator()));
    let args = if self.re_export_all_dependencies.is_empty() {
      oxc::allocator::Vec::from_iter_in([obj_arg], self)
    } else {
      let open_flag = ast::Argument::new_numeric_literal(SPAN, 2.0, None, self);
      oxc::allocator::Vec::from_iter_in([obj_arg, open_flag], self)
    };
    let export_call_expr = ast::Expression::new_call_expression(
      SPAN,
      Expression::new_identifier(SPAN, "__rolldown_runtime__.__exportAll", self),
      None,
      args,
      false,
      self,
    );

    // construct `var [binding_name_for_namespace_object_ref] = __exportAll({ prop_name: () => returned, ... })`
    let decl_stmt =
      Statement::new_var_decl(binding_name_for_namespace_object_ref, export_call_expr, self);
    vec![decl_stmt]
  }

  /// Module runner mode: `import(specifier)` with a specifier computed at runtime becomes
  /// `__rolldown_runtime__.dynamicImport(specifier, __rolldown_module_id__)`, so the runner
  /// resolves it from this module, through the bundler, as the build resolves a dynamic import.
  /// Left as `import()`, it would resolve from the payload's file.
  /// See internal-docs/module-runner/design.md.
  fn rewrite_runtime_dynamic_import(&self, it: &mut ast::Expression<'ast>) {
    let ast::Expression::ImportExpression(import_expr) = it else {
      return;
    };
    let mut arguments = oxc::allocator::Vec::from_array_in(
      [
        ast::Argument::from(import_expr.source.take_in(self)),
        ast::Argument::from(Expression::new_id_ref_expr(
          SPAN,
          crate::hmr::utils::MODULE_ID_PARAM_FOR_HMR,
          self,
        )),
      ],
      self,
    );
    // Kept for their side effects; the runner reads no import attributes.
    if let Some(options) = import_expr.options.take() {
      arguments.push(ast::Argument::from(options));
    }
    *it = ast::Expression::new_call_expression(
      SPAN,
      Expression::new_member_access_expr("__rolldown_runtime__", "dynamicImport", self),
      None,
      arguments,
      false,
      self,
    );
  }

  // Rewrite `import(...)` to sensible form.
  pub fn try_rewrite_dynamic_import(&self, it: &mut ast::Expression<'ast>) {
    let ast::Expression::ImportExpression(import_expr) = it else {
      return;
    };

    let Some(rec_idx) = self.module.imports.get(&import_expr.node_id()) else {
      if self.module_runner && import_expr.phase.is_none() {
        self.rewrite_runtime_dynamic_import(it);
      }
      return;
    };

    let Some(importee_idx) = self.module.import_records[*rec_idx].resolved_module else {
      return;
    };

    let importee = match &self.modules[importee_idx] {
      Module::Normal(importee) => importee,
      // Module runner mode: `import('<external>')` -> `__rolldown_runtime__.importExternal(id)`,
      // so a runner resolves and can replace it.
      Module::External(ext) if self.module_runner => {
        let importer =
          Expression::new_id_ref_expr(SPAN, crate::hmr::utils::MODULE_ID_PARAM_FOR_HMR, self);
        *it = self.make_runtime_call_with_id_and_arg("importExternal", ext.id.as_str(), importer);
        return;
      }
      // Not a normal module, skip
      Module::External(_) => return,
    };

    let is_node_mode = self.module.should_consider_node_esm_spec_for_dynamic_import();

    // TODO: hyf0 should switch to a more robust way to identify lazy proxy modules
    if is_lazy_proxy(&importee.id) {
      *it = create_request_lazy_call(&importee.stable_id, is_node_mode, self);
      return;
    }

    // The target is not a static dep, so the payload that carries this module does not carry
    // it, and the client may not have it. `loadDynamic` pulls it from the server when needed,
    // runs it, and resolves to its exports.
    // See internal-docs/hmr/design.md, "Plain `import()` in a factory".
    let importee_id = ast::Expression::new_string_literal(
      SPAN,
      Str::from_str_in(&importee.stable_id, self),
      None,
      self,
    );
    let load_dynamic_call = Expression::new_call_with_arg(
      Expression::new_member_access_expr("__rolldown_runtime__", "loadDynamic", self),
      importee_id,
      false,
      self,
    );

    if !importee.exports_kind.is_commonjs() {
      *it = load_dynamic_call;
      return;
    }

    // `__rolldown_runtime__.loadDynamic('./foo.js').then(() => __rolldown_runtime__.__toESM(__rolldown_runtime__.loadExports('./foo.js')[, 1]))`
    let load_exports_call_expr = Expression::new_call_with_arg(
      Expression::new_member_access_expr("__rolldown_runtime__", "loadExports", self),
      ast::Expression::new_string_literal(
        SPAN,
        Str::from_str_in(&importee.stable_id, self),
        None,
        self,
      ),
      false,
      self,
    );
    let to_esm_call_expr = Expression::new_to_esm_wrapper(
      Expression::new_identifier(SPAN, "__rolldown_runtime__.__toESM", self),
      load_exports_call_expr,
      is_node_mode,
      self,
    );
    *it = ast::Expression::new_call_expression(
      SPAN,
      Expression::new_static_member_expression(
        SPAN,
        load_dynamic_call,
        IdentifierName::new(SPAN, "then", self),
        false,
        self,
      ),
      None,
      [ast::Argument::from(Expression::new_arrow_returning(to_esm_call_expr, self))],
      false,
      self,
    );
  }

  pub fn try_rewrite_require(
    &self,
    it: &mut ast::Expression<'ast>,
    ctx: &oxc_traverse::TraverseCtx<'ast, ()>,
  ) {
    let scoping = ctx.scoping();

    // Rewrite standalone `require` to `__rolldown_runtime__.loadExports`
    if let Some(id_ref) = it.as_identifier()
      && id_ref.name == CJS_REQUIRE_REF_STR
      && id_ref.is_global_reference(scoping)
      && !ctx.parent().is_call_expression()
      // Module runner mode: `rewrite_common_js_global`.
      && !self.module_runner
    {
      *it = Expression::new_member_access_expr("__rolldown_runtime__", "loadExports", self);
    }

    // Rewrite `require(...)` to `(require_xxx(), __rolldown_runtime__.loadExports())` or keep it as is for external module importee.
    let call_expr = match it {
      ast::Expression::CallExpression(call_expr) => call_expr,
      // `require?.(...)`: the scanner records it as a `require` call too.
      ast::Expression::ChainExpression(chain) => match &mut chain.expression {
        ast::ChainElement::CallExpression(call_expr) => call_expr,
        _ => return,
      },
      _ => return,
    };

    if !call_expr
      .callee
      .as_identifier()
      .is_some_and(|id| id.name == CJS_REQUIRE_REF_STR && id.is_global_reference(scoping))
    {
      return;
    }

    let Some(rec_idx) = self.module.imports.get(&call_expr.node_id()) else {
      return;
    };

    let rec = &self.module.import_records[*rec_idx];
    let Some(importee_idx) = rec.resolved_module else {
      return;
    };

    let Module::Normal(importee) = &self.modules[importee_idx] else {
      // Not a normal module, skip
      return;
    };

    if rec.meta.contains(ImportRecordMeta::IsRequireUnused) {
      *it = self.make_init_module_call(&self.modules[importee_idx]);
      return;
    }

    let is_importee_cjs = importee.exports_kind == rolldown_common::ExportsKind::CommonJs;

    // Use stable module ID for consistent runtime lookup
    let load_exports_call = Expression::new_call_with_arg(
      Expression::new_member_access_expr("__rolldown_runtime__", "loadExports", self),
      ast::Expression::new_string_literal(
        SPAN,
        Str::from_str_in(&importee.stable_id, self),
        None,
        self,
      ),
      false,
      self,
    );

    let load_exports_expr = if importee.meta.has_lazy_export() || is_importee_cjs {
      // Note that HMR finalizer is only able to see scanner-level exports_kind, this means that the result
      // from `determine_module_exports_kind` is not available here. So we have to use some heuristics to determine
      // whether the importee is CommonJS or has lazy export, and handle them in a special way.
      //
      // 1. For the case of `is_importee_cjs`,
      // the runtime will always have `module.exports`. This is determined in `determine_module_exports_kind`.
      //
      // 2. For the case of `has_lazy_export`,
      // here we're inside `try_rewrite_require`, which means the original code is `require(...)`.
      //
      // Modules that have lazy export is of these `ModuleType`: `Json`, `Text`, `Base64`, `Dataurl`.
      // These data type does not have `export`, `module.exports` or any export keyword at runtime,
      // so they're `ExportsKind::None` by default.
      //
      // For those lazy export modules, if `ImportKind` is `Require`, which is the case here,
      // and the importee has `ExportsKind::None`, then the importee's `WrapKind` is set to `WrapKind::Cjs`.
      // So here we know for sure that the importee is using `module.exports` at runtime.
      // So `loadExports(id)` returns the value directly.
      //
      // This is a way to mimic the same mechanism of `determine_module_exports_kind`.
      //
      // TODO(hana): we should think about a more robust way to track the consolidated export type of a module in the future.
      // Listing all the special cases like this is error-prone.
      load_exports_call
    } else if rec.meta.contains(ImportRecordMeta::JsonModule) {
      // Vite-mode JSON: ESM-wrapped at runtime, unwrap to the JSON value.
      let to_commonjs_call = Expression::new_call_with_arg(
        Expression::new_member_access_expr("__rolldown_runtime__", "__toCommonJS", self),
        load_exports_call,
        false,
        self,
      );
      Expression::new_static_member_expression(
        SPAN,
        to_commonjs_call,
        IdentifierName::new(SPAN, "default", self),
        false,
        self,
      )
    } else {
      Expression::new_call_with_arg(
        Expression::new_member_access_expr("__rolldown_runtime__", "__toCommonJS", self),
        load_exports_call,
        false,
        self,
      )
    };

    // `require` is a static record and an execution point: init through the one
    // registry gate — a resident module short-circuits, a carried factory runs.
    // Turn `require('./foo.js')` into
    // `(__rolldown_runtime__.initModule('./foo.js'), __rolldown_runtime__.loadExports('./foo.js'))`
    *it = Expression::new_seq_in_parens(
      self.make_init_module_call(&self.modules[importee_idx]),
      load_exports_expr,
      self,
    );
  }

  /// `__rolldown_runtime__.initModule("<stable id>")`
  pub fn make_init_module_call(&self, module: &Module) -> ast::Expression<'ast> {
    Expression::new_call_with_arg(
      Expression::new_member_access_expr("__rolldown_runtime__", "initModule", self),
      self.registry_id_expr(module),
      false,
      self,
    )
  }
}

impl<'ast> GetAstBuilder<'ast> for HmrAstFinalizer<'_, 'ast> {
  type Builder = AstBuilder<'ast>;

  #[inline]
  fn builder(&self) -> &AstBuilder<'ast> {
    &self.ast_builder
  }
}

impl<'ast> GetAllocator<'ast> for HmrAstFinalizer<'_, 'ast> {
  #[inline]
  fn allocator(&self) -> &'ast oxc::allocator::Allocator {
    self.ast_builder.allocator()
  }
}

pub struct NamedExport {
  pub local_binding: SymbolId,
}

/// The name that holds an importee's namespace in an HMR factory.
///
/// The name must not depend on the module's place in the payload, because the same factory
/// code goes into many payloads:
///
/// - A normal importee is a `var` inside the importer's factory. The map that calls this is
///   keyed by importee, so the first record id alone keeps the name unique there.
/// - An external importee is an `import * as` at the payload top level, which all modules of
///   the payload share. So its name also holds the importer's stable id, escaped with no `_`,
///   so the first `_` ends it. The `import$` prefix keeps it apart from the `var` names.
fn hmr_import_binding_name(
  importer_stable_id: &str,
  importee: &Module,
  rec_id: ImportRecordIdx,
) -> String {
  match importee {
    Module::Normal(_) => format!("import_{}_{}", importee.repr_name(), rec_id.raw()),
    Module::External(_) => {
      external_import_binding_name(importer_stable_id, rec_id.raw(), importee.repr_name())
    }
  }
}

/// `import$<escaped importer id>_<rec>_<importee repr>`. The escape keeps ASCII letters and
/// digits and writes every other byte as `$` plus two hex digits. `$` itself is escaped too,
/// so two different importer ids never give the same text.
fn external_import_binding_name(importer_stable_id: &str, rec: u32, importee_repr: &str) -> String {
  let mut name = String::from("import$");
  for byte in importer_stable_id.bytes() {
    if byte.is_ascii_alphanumeric() {
      name.push(char::from(byte));
    } else {
      write!(name, "${byte:02x}").unwrap();
    }
  }
  write!(name, "_{rec}_{importee_repr}").unwrap();
  name
}

/// Lazy evaluation: whether an import of `start` may leave it to run on first use. It may when
/// no module in its static closure (`start` included) has side effects, is CommonJS, has
/// top-level await, or has synthesized exports. Externals are loaded before the payload runs,
/// so they never block it. Running such a module later, or never, changes nothing observable
/// but the time it runs, the TDZ errors of a cycle, and when the load error of an external it
/// imports is thrown.
/// The verdict is part of the render cache key of an importer (`HmrStage::factory_inputs`),
/// because it reads the whole closure. See internal-docs/module-runner/design.md.
pub fn is_deferrable(
  modules: &IndexModules,
  stmt_infos: &crate::type_alias::IndexStmtInfos,
  memo: &mut FxHashMap<ModuleIdx, bool>,
  start: ModuleIdx,
) -> bool {
  if let Some(&known) = memo.get(&start) {
    return known;
  }
  let mut seen = rustc_hash::FxHashSet::default();
  seen.insert(start);
  let mut stack = vec![start];
  let mut deferrable = true;
  while let Some(idx) = stack.pop() {
    match memo.get(&idx) {
      Some(true) => continue,
      Some(false) => {
        deferrable = false;
        break;
      }
      None => {}
    }
    let Module::Normal(module) = &modules[idx] else { continue };
    // With tree-shaking off (dev mode), modules are not analyzed: read their statements.
    let has_side_effects = match module.side_effects {
      rolldown_common::side_effects::DeterminedSideEffects::NoTreeshake => {
        stmt_infos.get(idx).is_none_or(|stmt_infos| {
          stmt_infos.iter().any(|stmt_info| {
            stmt_info.eval_flags.contains(rolldown_common::StmtEvalFlags::UnknownSideEffect)
          })
        })
      }
      ref side_effects => side_effects.has_side_effects(),
    };
    if has_side_effects
      || module.exports_kind.is_commonjs()
      || module.ast_usage.contains(rolldown_common::EcmaModuleAstUsage::TopLevelAwait)
      || module.meta.has_lazy_export()
      || is_lazy_proxy(&module.id)
    {
      deferrable = false;
      break;
    }
    for rec in &module.import_records {
      if !rec.kind.is_static() {
        continue;
      }
      if let Some(dep) = rec.resolved_module
        && seen.insert(dep)
      {
        stack.push(dep);
      }
    }
  }
  if deferrable {
    for idx in seen {
      memo.insert(idx, true);
    }
  } else {
    memo.insert(start, false);
  }
  deferrable
}

#[cfg(test)]
mod tests {
  use super::external_import_binding_name;

  fn external_binding_name(importer: &str, rec: u32) -> String {
    external_import_binding_name(importer, rec, "react")
  }

  #[test]
  fn hmr_import_binding_name_escapes_the_importer_id() {
    assert_eq!(external_binding_name("src/a.js", 0), "import$src$2fa$2ejs_0_react");
    assert_eq!(external_binding_name("a_$b", 3), "import$a$5f$24b_3_react");
  }

  #[test]
  fn hmr_import_binding_name_is_unique_per_importer_and_record() {
    assert_ne!(external_binding_name("src/a.js", 12), external_binding_name("src/a1.js", 2));
    assert_ne!(external_binding_name("a$2e", 0), external_binding_name("a.", 0));
    assert_ne!(
      external_import_binding_name("a", 1, "b_2_c"),
      external_import_binding_name("a_1_b", 2, "c")
    );
  }
}
